from dataclasses import dataclass
from pathlib import Path
import threading
import os

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", "20000000")
import cv2
import numpy as np


class ImageInputError(ValueError):
    pass


@dataclass
class DetectedFace:
    bbox: dict[str, int]
    confidence: float
    embedding: np.ndarray


class FaceEngine:
    MODEL_VERSION = "yunet-2023mar+sface-2021dec"

    def __init__(self, detector_model: Path, recognizer_model: Path, max_image_bytes: int = 8 * 1024 * 1024, max_pixels: int = 20_000_000, max_faces: int = 50):
        self.detector_model = detector_model
        self.recognizer_model = recognizer_model
        self.max_image_bytes = max_image_bytes
        self.max_pixels = max_pixels
        self.max_faces = max_faces
        self._lock = threading.RLock()
        self._detector = None
        self._recognizer = None

    def _load(self) -> None:
        if self._detector is not None:
            return
        if not self.detector_model.is_file() or not self.recognizer_model.is_file():
            raise RuntimeError("Face models are missing. Follow face_service/README.md to download and verify them.")
        self._detector = cv2.FaceDetectorYN.create(str(self.detector_model), "", (320, 320), 0.8, 0.3, self.max_faces)
        self._recognizer = cv2.FaceRecognizerSF.create(str(self.recognizer_model), "")

    def infer(self, image_bytes: bytes) -> list[DetectedFace]:
        if not image_bytes or len(image_bytes) > self.max_image_bytes:
            raise ImageInputError("Image is empty or exceeds the configured size limit.")
        encoded = np.frombuffer(image_bytes, dtype=np.uint8)
        image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
        if image is None:
            raise ImageInputError("Upload is not a supported, decodable image.")
        height, width = image.shape[:2]
        if width < 32 or height < 32 or width * height > self.max_pixels:
            raise ImageInputError("Image dimensions are outside the accepted range.")
        with self._lock:
            self._load()
            self._detector.setInputSize((width, height))
            _, faces = self._detector.detect(image)
            if faces is None:
                return []
            if len(faces) > self.max_faces:
                raise ImageInputError(f"Image contains more than {self.max_faces} detected faces.")
            results = []
            for face in faces:
                aligned = self._recognizer.alignCrop(image, face)
                raw_embedding = self._recognizer.feature(aligned).astype(np.float32).reshape(-1)
                norm = float(np.linalg.norm(raw_embedding))
                if not np.isfinite(raw_embedding).all() or norm <= 1e-12:
                    continue
                embedding = raw_embedding / norm
                x, y, box_width, box_height = (int(round(float(value))) for value in face[:4])
                x, y = max(0, x), max(0, y)
                box_width, box_height = max(0, min(box_width, width - x)), max(0, min(box_height, height - y))
                results.append(DetectedFace(
                    bbox={"x": x, "y": y, "width": box_width, "height": box_height},
                    confidence=float(face[14]),
                    embedding=embedding,
                ))
            return results

    @staticmethod
    def similarity(left: np.ndarray, right: np.ndarray) -> float:
        return float(np.clip(np.dot(left, right), -1.0, 1.0))
