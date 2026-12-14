# Local Face Recognition Service

This is a separate FastAPI service for local image detection, consent-gated enrollment, matching, and one-to-one verification. It does not call a cloud AI API and does not store uploaded image bytes. It stores face embeddings only as AES-256-GCM authenticated ciphertext. The service must remain on loopback or a protected private network and must use HTTPS if any traffic crosses an untrusted network.

## Prerequisites and setup

Use Python 3.11 or 3.12. In PowerShell from the repository root:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r face_service\requirements.txt
python face_service\download_models.py
```

The model script downloads only the pinned OpenCV Zoo YuNet detector and SFace recognizer and verifies SHA-256 before saving. YuNet directory artifacts are documented as MIT licensed. SFace model metadata describes the directory as Apache-2.0, but verify pretrained weight and training-data rights before commercial distribution; a code license alone is not a substitute for that review.

Set process environment secrets; generate each value locally and do not commit them:

```powershell
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$apiKeyBytes = New-Object byte[] 32
$rng.GetBytes($apiKeyBytes)
$env:FACE_API_KEY = [Convert]::ToBase64String($apiKeyBytes)
$encryptionKeyBytes = New-Object byte[] 32
$rng.GetBytes($encryptionKeyBytes)
$env:FACE_ENCRYPTION_KEY = [Convert]::ToBase64String($encryptionKeyBytes)
$rng.Dispose()
python -m face_service
```

By default, the API binds to `127.0.0.1:8000`, creates `data/face_profiles.sqlite`, and uses model files under `face_service/models`. Configure `FACE_DB_PATH`, `FACE_DETECTOR_MODEL`, and `FACE_RECOGNIZER_MODEL` to change paths. `FACE_MATCH_THRESHOLD` defaults to `0.363`, matching the OpenCV SFace reference threshold; it is an uncalibrated starting point only. Validate and tune it against authorized representative evaluation data before any operational use. The returned similarity is not proof of identity.

## API

Every endpoint except `GET /health` requires `Authorization: Bearer $FACE_API_KEY`. Uploads accept JPEG, PNG, or WebP up to 8 MiB; decoded images are limited to 20 megapixels. Only the local service processes image contents, which remain in memory for the request.

1. Record a consent event before enrolling. The platform operator is responsible for obtaining and documenting genuine, informed, purpose-specific consent and offering the required alternative; the boolean here is an attestation, not a consent collection workflow.

```http
POST /consents
Content-Type: application/json
Authorization: Bearer <service-key>

{"subject_reference":"staff-123","purpose":"attendance","notice_version":"attendance-notice-v1","consent_confirmed":true}
```

2. Register exactly one face, with the returned consent ID and same subject reference:

```powershell
curl.exe -X POST http://127.0.0.1:8000/profiles/register `
  -H "Authorization: Bearer $env:FACE_API_KEY" `
  -F "subject_reference=staff-123" `
  -F "consent_id=<consent-id>" `
  -F "image=@C:\path\to\consenting-test-subject.jpg"
```

3. Detect all faces in an image (no matching): `POST /faces/detect` with multipart field `image`.

4. Match every detected face against active-consent profiles: `POST /faces/match` with multipart field `image`. Response includes `faces_detected` and per-face `bbox`, `profile_id`, `similarity_score`, `recognition_status` (`matched`/`unknown`), and a decision caution. More than one face is supported.

5. Verify one face against a specific profile: `POST /faces/verify/{profile_id}` with multipart field `image`. Exactly one face is required. This is a similarity check, not an identity proof or authorization decision.

6. Withdraw consent and delete linked templates: `DELETE /consents/{consent_id}`. Database backups, snapshots, and WAL lifecycle also need a defined deletion policy.

OpenAPI and Swagger UI are disabled by default to reduce exposed service surface. Enable only in a development-only deployment if needed.

## Tests

```powershell
pytest face_service\tests -q
```

The API tests use deterministic fake embeddings to validate routing, validation, consent gating, encrypted persistence, matched/unknown decisions, multi-face response shape, authentication, and withdrawal. They do not claim to measure real model accuracy or spoof resistance. Use only consented test subjects for a separate real-image acceptance test. The repository does not include face photos.

## Security / limitations

- Keep `FACE_API_KEY` and the independent 32-byte `FACE_ENCRYPTION_KEY` in a secret store, never source control. Losing the encryption key makes templates unrecoverable; rotate with a planned re-enrollment/migration process.
- AES-GCM protects template bytes at rest in SQLite, but host access, the process, memory, and backups remain sensitive. Protect the host and backups; use a separate key management system in production.
- Consent storage records an operator-provided attestation and notice version. It cannot determine whether consent was free, informed, or valid. Add authenticated operator/subject identity, role scopes, independent consent/withdrawal evidence, audit review, and legal/DPIA work before live deployment.
- Current API authentication is a single shared bearer secret; it is service-to-service protection for a local pilot, not production user authorization or tenant isolation. The in-memory rate limit is per process.
- No liveness detection is implemented in this phase. Do not use outputs alone for attendance, access, pay, or disciplinary decisions; provide human review and a non-biometric alternative.
- Uploaded image bytes and raw embeddings are not written to the database or logs. SQLite WAL and backups still require secure access and retention handling.
