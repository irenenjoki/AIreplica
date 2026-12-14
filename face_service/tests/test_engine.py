import cv2
import numpy as np
import pytest

from face_service.engine import FaceEngine, ImageInputError


def test_rejects_empty_undecodable_and_undersized_images(tmp_path):
    engine = FaceEngine(tmp_path / "missing-detector.onnx", tmp_path / "missing-recognizer.onnx")
    with pytest.raises(ImageInputError):
        engine.infer(b"")
    with pytest.raises(ImageInputError):
        engine.infer(b"not an image")

    ok, tiny = cv2.imencode(".png", np.zeros((16, 16, 3), dtype=np.uint8))
    assert ok
    with pytest.raises(ImageInputError, match="dimensions"):
        engine.infer(tiny.tobytes())


def test_cosine_similarity_is_bounded_and_expected():
    left = np.array([1.0, 0.0], dtype=np.float32)
    same = np.array([1.0, 0.0], dtype=np.float32)
    orthogonal = np.array([0.0, 1.0], dtype=np.float32)
    assert FaceEngine.similarity(left, same) == pytest.approx(1.0)
    assert FaceEngine.similarity(left, orthogonal) == pytest.approx(0.0)
