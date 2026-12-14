"""Fetch pinned OpenCV Zoo model artifacts and verify their SHA-256 hashes."""
from hashlib import sha256
from pathlib import Path
from urllib.request import Request, urlopen


ARTIFACTS = {
    "face_detection_yunet_2023mar.onnx": (
        "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    ),
    "face_recognition_sface_2021dec.onnx": (
        "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
        "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    ),
}


def main() -> None:
    target_dir = Path(__file__).parent / "models"
    target_dir.mkdir(parents=True, exist_ok=True)
    for filename, (url, expected_hash) in ARTIFACTS.items():
        target = target_dir / filename
        if target.exists() and sha256(target.read_bytes()).hexdigest() == expected_hash:
            print(f"Verified existing {filename}")
            continue
        request = Request(url, headers={"User-Agent": "Arisa-Face-Model-Setup/1.0"})
        with urlopen(request, timeout=90) as response:
            content = response.read()
        actual_hash = sha256(content).hexdigest()
        if actual_hash != expected_hash:
            raise SystemExit(f"SHA-256 mismatch for {filename}: {actual_hash}")
        target.write_bytes(content)
        print(f"Downloaded and verified {filename}")


if __name__ == "__main__":
    main()
