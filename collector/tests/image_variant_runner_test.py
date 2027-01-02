"""Local synthetic tests for the pinned Pillow derivative runner (no network)."""
import io
import json
import os
import runpy
import time
import sys
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from hashlib import sha256
from pathlib import Path

from PIL import Image, ImageDraw
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from image_variant_runner import Api, PREVIEW, USER_AGENT, encode_webp90, Failure, run


def synthetic_jpeg():
    im = Image.new("RGB", (640, 480), "white")
    d = ImageDraw.Draw(im)
    for i in range(20):
        d.text((20, 20+i*20), f"synthetic original number {i:02}", fill="black")
    out = io.BytesIO()
    im.save(out, format="JPEG", quality=97)
    return out.getvalue()


class MockApi:
    def __init__(self, original):
        self.original = original
        self.uploads = []
        self.failures = []
        self.cleanups = 0
        self.date = "2027-01-02"

    def retry_cleanup(self):
        self.cleanups += 1
        return {"removed": 0, "pending": 0, "protected": 0}

    def pending(self, after, limit):
        ids = [i for i in (1, 2, 3) if i > after][:limit]
        return {"beijingDate": self.date, "items": [
            {"id": i, "sha256": sha256(self.original).hexdigest(), "byteSize": len(self.original)} for i in ids],
            "nextAfterId": ids[-1] if ids else after, "hasMore": bool(ids and ids[-1] < 3)}

    def source(self, i):
        if i == 2:
            raise Failure("source_missing")
        return self.original, sha256(self.original).hexdigest()

    def upload(self, i, original_sha, copy):
        self.uploads.append((i, original_sha, copy))

    def failure(self, i, code):
        self.failures.append((i, code))


class VariantTest(unittest.TestCase):
    def test_real_same_size_webp90_is_deterministic_and_source_unchanged(self):
        raw = synthetic_jpeg()
        original_hash = sha256(raw).hexdigest()
        first = encode_webp90(raw)
        second = encode_webp90(raw)
        self.assertEqual((first.width, first.height, first.frames), (640, 480, 1))
        self.assertEqual(first.data, second.data)
        self.assertEqual(first.sha, sha256(first.data).hexdigest())
        self.assertEqual(sha256(raw).hexdigest(), original_hash)
        self.assertLess(len(first.data), len(raw))
        with Image.open(io.BytesIO(first.data)) as im:
            self.assertEqual(im.format, "WEBP")
            self.assertEqual(im.size, (640, 480))
        print(f"synthetic source {len(raw)} bytes -> {len(first.data)} bytes")

    def test_animated_transparent_copy_keeps_shape_and_frames(self):
        a = Image.new("RGBA", (48, 32), (0, 0, 0, 0))
        b = a.copy()
        ImageDraw.Draw(a).rectangle((0, 0, 10, 10), fill="red")
        ImageDraw.Draw(b).rectangle((12, 12, 22, 22), fill="blue")
        out = io.BytesIO()
        a.save(out, format="GIF", save_all=True, append_images=[b], duration=[120, 180], loop=0, transparency=0)
        copy = encode_webp90(out.getvalue())
        self.assertEqual((copy.width, copy.height, copy.frames), (48, 32, 2))

    def test_failed_item_does_not_block_following_pending_items(self):
        api = MockApi(synthetic_jpeg())
        result = run(api, 3, 10, automatic=True)
        self.assertEqual((result["attempted"],result["ready"],result["failed"]), (3, 2, 1))
        self.assertEqual([i for i, _, _ in api.uploads], [1, 3])
        self.assertEqual(api.failures, [(2, "source_missing")])
        self.assertEqual(api.cleanups, 1)

    def test_explicit_project_user_agent_and_no_secret_http_diagnostic(self):
        class Opener:
            def open(self, request, timeout):
                # Fixture value only: diagnostics never include it or URL/body.
                self.request = request
                raise HTTPError(request.full_url, 403, "fixture", {}, None)
        api=Api(PREVIEW,"fixture-token","2027-01-02")
        api.opener=Opener()
        with self.assertRaises(Failure) as caught:
            api.source(4241)
        self.assertEqual(api.opener.request.get_header("User-agent"),USER_AGENT)
        self.assertEqual(caught.exception.detail(),{"reason":"network","httpStatus":403,"stage":"source"})
        self.assertNotIn("fixture-token",json.dumps(caught.exception.detail()))

    def test_optional_preflight_uses_same_application_user_agent(self):
        class Opener:
            def open(self, request, timeout):
                self.request=request
                raise HTTPError(request.full_url,404,"fixture",{},None)
        opener=Opener()
        with patch("urllib.request.build_opener",return_value=opener), patch.dict(os.environ,{
                "IMAGE_VARIANT_JOB_START":str(int(time.time())),"COLLECTOR_API_BASE_URL":PREVIEW,
                "COLLECTOR_INGEST_TOKEN":"fixture-token","GITHUB_OUTPUT":""},clear=False):
            runpy.run_path(str(Path(__file__).resolve().parents[1]/"src"/"image_variant_preflight.py"))
        self.assertEqual(opener.request.get_header("User-agent"),USER_AGENT)
        self.assertTrue(opener.request.full_url.startswith(PREVIEW+"/api/collector/image-variants/pending?"))

    def test_invalid_and_oversized_source_are_rejected(self):
        with self.assertRaises(Failure):
            encode_webp90(b"not an image")
        with self.assertRaises(Failure):
            encode_webp90(b"0" * (10*1024*1024+1))


if __name__ == "__main__":
    unittest.main()
