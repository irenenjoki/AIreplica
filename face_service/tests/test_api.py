from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from face_service.app import create_app
from face_service.config import Settings
from face_service.crypto import TemplateCipher
from face_service.engine import DetectedFace, ImageInputError
from face_service.store import ProfileStore


class FakeEngine:
    def infer(self, image: bytes):
        if image == b"bad-image":
            raise ImageInputError("Upload is not a supported, decodable image.")
        if image == b"no-faces":
            return []
        vectors = {
            b"face-a": np.array([1.0, 0.0], dtype=np.float32),
            b"face-a2": np.array([0.99, 0.01], dtype=np.float32),
            b"face-b": np.array([0.0, 1.0], dtype=np.float32),
            b"multi": np.array([1.0, 0.0], dtype=np.float32),
        }
        vector = vectors.get(image, vectors[b"face-a"])
        first = DetectedFace({"x": 2, "y": 3, "width": 20, "height": 20}, 0.99, vector)
        if image == b"multi":
            second = DetectedFace({"x": 28, "y": 3, "width": 20, "height": 20}, 0.98, vectors[b"face-b"])
            return [first, second]
        return [first]


def make_client(tmp_path: Path):
    settings = Settings(
        database_path=tmp_path / "profiles.sqlite",
        detector_model=tmp_path / "detector.onnx",
        recognizer_model=tmp_path / "recognizer.onnx",
        encryption_key="",
        api_key="test-api-key",
        match_threshold=0.8,
    )
    app = create_app(settings, engine=FakeEngine(), store=ProfileStore(settings.database_path), cipher=TemplateCipher(bytes(range(32))))
    return TestClient(app), {"Authorization": "Bearer test-api-key"}


def post_image(client, headers, path, content, **data):
    return client.post(path, headers=headers, data=data, files={"image": ("sample.jpg", content, "image/jpeg")})


def test_detection_handles_zero_and_multiple_faces_and_bad_input(tmp_path):
    client, headers = make_client(tmp_path)
    zero = post_image(client, headers, "/faces/detect", b"no-faces")
    many = post_image(client, headers, "/faces/detect", b"multi")
    bad = post_image(client, headers, "/faces/detect", b"bad-image")
    assert zero.status_code == 200 and zero.json()["faces_detected"] == 0
    assert many.status_code == 200 and len(many.json()["faces"]) == 2
    assert many.json()["faces"][0]["bbox"] == {"x": 2, "y": 3, "width": 20, "height": 20}
    assert bad.status_code == 422


def test_consent_registration_matching_verification_unknown_and_withdrawal(tmp_path):
    client, headers = make_client(tmp_path)
    refused = client.post("/consents", headers=headers, json={"subject_reference": "staff-1", "purpose": "attendance", "notice_version": "v1", "consent_confirmed": False})
    assert refused.status_code == 400
    consent = client.post("/consents", headers=headers, json={"subject_reference": "staff-1", "purpose": "attendance", "notice_version": "v1", "consent_confirmed": True})
    consent_id = consent.json()["consent_id"]

    denied = post_image(client, headers, "/profiles/register", b"face-a", subject_reference="staff-2", consent_id=consent_id)
    assert denied.status_code == 403
    registered = post_image(client, headers, "/profiles/register", b"face-a", subject_reference="staff-1", consent_id=consent_id)
    assert registered.status_code == 200
    profile_id = registered.json()["profile_id"]

    match = post_image(client, headers, "/faces/match", b"face-a2")
    assert match.json()["faces"][0]["recognition_status"] == "matched"
    assert match.json()["faces"][0]["profile_id"] == profile_id
    unknown = post_image(client, headers, "/faces/match", b"face-b")
    assert unknown.json()["faces"][0]["recognition_status"] == "unknown"
    verification = post_image(client, headers, f"/faces/verify/{profile_id}", b"face-a")
    assert verification.json()["recognition_status"] == "matched"
    assert verification.json()["verification_is_proof"] is False

    withdrawn = client.delete(f"/consents/{consent_id}", headers=headers)
    assert withdrawn.status_code == 200
    after_withdrawal = post_image(client, headers, "/faces/match", b"face-a")
    assert after_withdrawal.json()["faces"][0]["recognition_status"] == "unknown"


def test_all_routes_require_service_authentication(tmp_path):
    client, _ = make_client(tmp_path)
    response = client.post("/faces/detect", files={"image": ("a.jpg", b"x", "image/jpeg")})
    assert response.status_code == 401
