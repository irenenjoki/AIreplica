from dataclasses import dataclass
import os
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    database_path: Path
    detector_model: Path
    recognizer_model: Path
    encryption_key: str
    api_key: str
    match_threshold: float = 0.363
    max_image_bytes: int = 8 * 1024 * 1024
    max_image_pixels: int = 20_000_000
    max_faces: int = 50

    @classmethod
    def from_env(cls) -> "Settings":
        threshold = float(os.getenv("FACE_MATCH_THRESHOLD", "0.363"))
        if not 0.0 < threshold <= 1.0:
            raise ValueError("FACE_MATCH_THRESHOLD must be in (0, 1].")
        return cls(
            database_path=Path(os.getenv("FACE_DB_PATH", "./data/face_profiles.sqlite")),
            detector_model=Path(os.getenv("FACE_DETECTOR_MODEL", "./face_service/models/face_detection_yunet_2023mar.onnx")),
            recognizer_model=Path(os.getenv("FACE_RECOGNIZER_MODEL", "./face_service/models/face_recognition_sface_2021dec.onnx")),
            encryption_key=os.getenv("FACE_ENCRYPTION_KEY", ""),
            api_key=os.getenv("FACE_API_KEY", ""),
            match_threshold=threshold,
        )
