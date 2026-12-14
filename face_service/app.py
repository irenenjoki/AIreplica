import asyncio
import hmac
import logging
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from uuid import uuid4

import numpy as np
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from face_service.config import Settings
from face_service.crypto import EncryptionError, TemplateCipher, load_aes_key
from face_service.engine import FaceEngine, ImageInputError
from face_service.store import ProfileStore

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("arisa.face")
MAX_BODY_BYTES = 8 * 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}


class ConsentRequest(BaseModel):
    subject_reference: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$")
    purpose: str = Field(min_length=1, max_length=200)
    notice_version: str = Field(min_length=1, max_length=64)
    consent_confirmed: bool


class RegistrationResult(BaseModel):
    profile_id: str
    subject_reference: str
    faces_detected: int
    bbox: dict[str, int]
    recognition_status: str = "registered"
    note: str = "Registration records a template; it does not prove identity."


def create_app(settings: Settings | None = None, engine: FaceEngine | None = None, store: ProfileStore | None = None, cipher: TemplateCipher | None = None, api_key: str | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    state: dict = {"engine": engine, "store": store, "cipher": cipher, "api_key": api_key or settings.api_key}
    if cipher is None and settings.encryption_key:
        try:
            state["cipher"] = TemplateCipher(load_aes_key(settings.encryption_key))
        except EncryptionError as exc:
            logger.error("Biometric encryption configuration is invalid: %s", exc)
    if store is None:
        try:
            state["store"] = ProfileStore(settings.database_path)
        except Exception:
            logger.exception("Biometric database could not be initialized")

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield

    app = FastAPI(title="Arisa Local Face Service", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.services = state
    app.state.settings = settings
    app.state.limits = defaultdict(deque)

    async def authorize(request: Request, authorization: str | None = Header(default=None)) -> None:
        expected = request.app.state.services["api_key"]
        supplied = authorization.removeprefix("Bearer ") if authorization and authorization.startswith("Bearer ") else ""
        if not expected or not hmac.compare_digest(supplied.encode(), expected.encode()):
            raise HTTPException(status_code=401, detail="Unauthorized")
        now = time.monotonic()
        events = request.app.state.limits[request.client.host if request.client else "unknown"]
        while events and events[0] < now - 60:
            events.popleft()
        if len(events) >= 60:
            raise HTTPException(status_code=429, detail="Request rate limit exceeded")
        events.append(now)

    def get_engine(request: Request) -> FaceEngine:
        svc = request.app.state.services
        if svc["engine"] is None:
            svc["engine"] = FaceEngine(
                request.app.state.settings.detector_model,
                request.app.state.settings.recognizer_model,
                request.app.state.settings.max_image_bytes,
                request.app.state.settings.max_image_pixels,
                request.app.state.settings.max_faces,
            )
        return svc["engine"]

    def require_storage(request: Request) -> tuple[ProfileStore, TemplateCipher]:
        svc = request.app.state.services
        if svc["store"] is None or svc["cipher"] is None:
            raise HTTPException(status_code=503, detail="Secure biometric storage is not configured")
        return svc["store"], svc["cipher"]

    async def read_image(upload: UploadFile) -> bytes:
        if upload.content_type not in ALLOWED_IMAGE_TYPES:
            raise HTTPException(status_code=415, detail="Upload must be JPEG, PNG, or WebP")
        chunks, size = [], 0
        while chunk := await upload.read(64 * 1024):
            size += len(chunk)
            if size > MAX_BODY_BYTES:
                raise HTTPException(status_code=413, detail="Image exceeds the 8 MiB limit")
            chunks.append(chunk)
        return b"".join(chunks)

    def infer(engine_obj: FaceEngine, image: bytes):
        try:
            return engine_obj.infer(image)
        except ImageInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            logger.warning("Face inference unavailable: %s", exc)
            raise HTTPException(status_code=503, detail="Local face models are unavailable") from exc

    async def match_faces(faces, request: Request, profile_id: str | None = None):
        db, template_cipher = require_storage(request)
        eligible = db.profiles(profile_id)
        decoded = []
        for profile in eligible:
            try:
                vector = np.frombuffer(template_cipher.decrypt(profile["encrypted_template"]), dtype=np.float32)
                if vector.ndim == 1 and vector.size:
                    decoded.append((profile["id"], vector))
            except Exception:
                logger.exception("Stored biometric template failed authentication/decryption")
        settings_ = request.app.state.settings
        outputs = []
        for face in faces:
            best_id, best_score = None, -1.0
            for candidate_id, template in decoded:
                if template.shape != face.embedding.shape:
                    continue
                score = FaceEngine.similarity(face.embedding, template)
                if score > best_score:
                    best_id, best_score = candidate_id, score
            matched = best_id is not None and best_score >= settings_.match_threshold
            outputs.append({
                "bbox": face.bbox,
                "profile_id": best_id if matched else None,
                "similarity_score": round(best_score, 6) if best_id is not None else None,
                "recognition_status": "matched" if matched else "unknown",
                "decision_note": "Similarity is a probabilistic signal, not proof of identity.",
            })
        return outputs

    @app.get("/health")
    async def health():
        return {"status": "ok", "engine": "local-opencv-yunet-sface", "models_loaded": bool(state["engine"])}

    @app.post("/consents", dependencies=[Depends(authorize)])
    async def create_consent(payload: ConsentRequest, request: Request):
        if not payload.consent_confirmed:
            raise HTTPException(status_code=400, detail="Explicit consent is required before enrollment")
        db, _ = require_storage(request)
        consent_id = str(uuid4())
        db.record_consent(consent_id, payload.subject_reference, payload.purpose, payload.notice_version)
        return {"consent_id": consent_id, "status": "active", "subject_reference": payload.subject_reference}

    @app.delete("/consents/{consent_id}", dependencies=[Depends(authorize)])
    async def withdraw_consent(consent_id: str, request: Request):
        db, _ = require_storage(request)
        if not db.withdraw_consent(consent_id):
            raise HTTPException(status_code=404, detail="Active consent not found")
        return {"consent_id": consent_id, "status": "withdrawn", "templates_deleted": True}

    @app.post("/faces/detect", dependencies=[Depends(authorize)])
    async def detect(request: Request, image: UploadFile = File(...)):
        faces = await asyncio.to_thread(infer, get_engine(request), await read_image(image))
        return {"faces_detected": len(faces), "faces": [{"bbox": face.bbox, "confidence": round(face.confidence, 6)} for face in faces]}

    @app.post("/profiles/register", response_model=RegistrationResult, dependencies=[Depends(authorize)])
    async def register(request: Request, subject_reference: str = Form(..., min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$"), consent_id: str = Form(..., min_length=1, max_length=64), image: UploadFile = File(...)):
        db, template_cipher = require_storage(request)
        if not db.active_consent(consent_id, subject_reference):
            raise HTTPException(status_code=403, detail="Active consent for this subject is required")
        faces = await asyncio.to_thread(infer, get_engine(request), await read_image(image))
        if len(faces) != 1:
            raise HTTPException(status_code=422, detail=f"Registration requires exactly one face; detected {len(faces)}")
        profile_id = str(uuid4())
        vector_bytes = faces[0].embedding.astype(np.float32).tobytes()
        db.add_profile(profile_id, subject_reference, consent_id, template_cipher.encrypt(vector_bytes), FaceEngine.MODEL_VERSION)
        return RegistrationResult(profile_id=profile_id, subject_reference=subject_reference, faces_detected=1, bbox=faces[0].bbox)

    @app.post("/faces/match", dependencies=[Depends(authorize)])
    async def match(request: Request, image: UploadFile = File(...)):
        faces = await asyncio.to_thread(infer, get_engine(request), await read_image(image))
        matched = await match_faces(faces, request)
        return {"faces_detected": len(faces), "faces": matched}

    @app.post("/faces/verify/{profile_id}", dependencies=[Depends(authorize)])
    async def verify(profile_id: str, request: Request, image: UploadFile = File(...)):
        faces = await asyncio.to_thread(infer, get_engine(request), await read_image(image))
        if len(faces) != 1:
            raise HTTPException(status_code=422, detail=f"Verification requires exactly one face; detected {len(faces)}")
        output = (await match_faces(faces, request, profile_id))[0]
        return {"faces_detected": 1, **output, "verification_is_proof": False}

    return app


app = create_app()
