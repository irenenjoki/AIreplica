import base64
import binascii
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class EncryptionError(ValueError):
    pass


def load_aes_key(encoded_key: str) -> bytes:
    if not encoded_key:
        raise EncryptionError("FACE_ENCRYPTION_KEY is required.")
    try:
        key = base64.urlsafe_b64decode(encoded_key.encode("ascii"))
    except (ValueError, UnicodeEncodeError, binascii.Error) as exc:
        raise EncryptionError("FACE_ENCRYPTION_KEY must be URL-safe base64.") from exc
    if len(key) != 32:
        raise EncryptionError("FACE_ENCRYPTION_KEY must decode to exactly 32 bytes.")
    return key


class TemplateCipher:
    """Versioned AES-256-GCM encryption for biometric template bytes."""

    PREFIX = b"ARISA-FACE-v1\0"

    def __init__(self, key: bytes):
        if len(key) != 32:
            raise EncryptionError("AES-256-GCM requires a 32-byte key.")
        self._cipher = AESGCM(key)

    def encrypt(self, plaintext: bytes) -> bytes:
        nonce = os.urandom(12)
        return self.PREFIX + nonce + self._cipher.encrypt(nonce, plaintext, self.PREFIX)

    def decrypt(self, ciphertext: bytes) -> bytes:
        if not ciphertext.startswith(self.PREFIX) or len(ciphertext) < len(self.PREFIX) + 12 + 16:
            raise EncryptionError("Invalid or unsupported encrypted template format.")
        start = len(self.PREFIX)
        nonce = ciphertext[start:start + 12]
        return self._cipher.decrypt(nonce, ciphertext[start + 12:], self.PREFIX)
