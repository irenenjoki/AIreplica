import pytest

from face_service.crypto import EncryptionError, TemplateCipher, load_aes_key


def test_template_cipher_round_trip_and_authentication():
    cipher = TemplateCipher(bytes(range(32)))
    sealed = cipher.encrypt(b"test-vector")
    assert b"test-vector" not in sealed
    assert cipher.decrypt(sealed) == b"test-vector"
    with pytest.raises(Exception):
        cipher.decrypt(sealed[:-1] + bytes([sealed[-1] ^ 1]))


def test_key_must_be_32_bytes():
    with pytest.raises(EncryptionError):
        load_aes_key("c2hvcnQ")
