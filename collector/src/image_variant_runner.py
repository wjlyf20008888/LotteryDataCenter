"""Preview-only derivative worker. It never writes an original image.
Uses the existing collector credential and a pinned Pillow WebP encoder,
with explicit day/cursor/size ceilings and no source-site recollection.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import io
import json
import os
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler

from PIL import Image, ImageSequence, features, __version__ as pillow_version

PREVIEW = "https://lottery-data-center-preview.liming12345688.workers.dev"
USER_AGENT = "LotteryDataCenter-Preview"
ENCODER = "pillow-12.3.0-webp90-m4"
MAX_BYTES = 10 * 1024 * 1024
MAX_PIXELS = 48_000_000
MAX_FRAMES = 100
ALLOWED = {"JPEG", "PNG", "GIF", "WEBP"}
Image.MAX_IMAGE_PIXELS = MAX_PIXELS
HEX = re.compile(r"^[0-9a-f]{64}$")


class Failure(Exception):
    def __init__(self, code: str, http_status: int | None = None, stage: str | None = None):
        self.code = code
        self.http_status = http_status if isinstance(http_status, int) and 100 <= http_status <= 599 else None
        self.stage = stage if stage in {"source", "upload", "pending", "cleanup", "retry"} else None
        super().__init__(code)

    def detail(self):
        result = {"reason": self.code}
        if self.http_status is not None:
            result["httpStatus"] = self.http_status
        if self.stage:
            result["stage"] = self.stage
        return result


class NoRedirect(HTTPRedirectHandler):
    # Never forward the existing collector Authorization header to a redirect.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class Encoded:
    data: bytes
    sha: str
    width: int
    height: int
    frames: int


def encode_webp90(original: bytes) -> Encoded:
    """Re-encode at identical raw pixel dimensions, including animated frames."""
    if not 0 < len(original) <= MAX_BYTES:
        raise Failure("too_large")
    try:
        with Image.open(io.BytesIO(original)) as source:
            if source.format not in ALLOWED:
                raise Failure("unsupported")
            width, height = source.size
            frames = int(getattr(source, "n_frames", 1))
            if not (0 < width <= 65535 and 0 < height <= 65535 and 0 < frames <= MAX_FRAMES
                    and width * height * frames <= MAX_PIXELS):
                raise Failure("too_large")
            options = {"format": "WEBP", "quality": 90, "method": 4}
            icc = source.info.get("icc_profile")
            if isinstance(icc, bytes) and len(icc) <= 256 * 1024:
                options["icc_profile"] = icc
            # Preserve display orientation without resizing or copying arbitrary
            # EXIF (including location). The source bytes and metadata stay intact.
            orientation = source.getexif().get(274)
            if orientation in range(2, 9):
                exif = Image.Exif()
                exif[274] = orientation
                options["exif"] = exif.tobytes()
            out = io.BytesIO()
            if frames == 1:
                # JPEG uses the same q90/method4 RGB path validated by samples.
                mode = "RGBA" if "A" in source.getbands() or "transparency" in source.info else "RGB"
                source.convert(mode).save(out, **options)
            else:
                copies, durations = [], []
                loop = int(source.info.get("loop", 0))
                for frame in ImageSequence.Iterator(source):
                    if frame.size != (width, height):
                        raise Failure("verification")
                    copies.append(frame.convert("RGBA"))
                    durations.append(max(1, int(frame.info.get("duration", 100) or 100)))
                if len(copies) != frames:
                    raise Failure("verification")
                copies[0].save(out, save_all=True, append_images=copies[1:], duration=durations, loop=loop, **options)
            compressed = out.getvalue()
        if not 0 < len(compressed) <= MAX_BYTES:
            raise Failure("too_large")
        with Image.open(io.BytesIO(compressed)) as verified:
            if verified.format != "WEBP" or verified.size != (width, height) or int(getattr(verified, "n_frames", 1)) != frames:
                raise Failure("verification")
            for frame in ImageSequence.Iterator(verified):
                frame.load()
                if frame.size != (width, height):
                    raise Failure("verification")
        return Encoded(compressed, sha256(compressed).hexdigest(), width, height, frames)
    except Failure:
        raise
    except Image.DecompressionBombError:
        raise Failure("too_large") from None
    except Exception:
        raise Failure("encode") from None


class Api:
    def __init__(self, base: str, token: str, date: str):
        parts = urlsplit(base)
        if base.rstrip("/") != PREVIEW or parts.scheme != "https" or parts.username or parts.password or parts.query or parts.fragment or not token:
            raise RuntimeError("preview configuration not authorized")
        self.base, self.token, self.date = PREVIEW, token, date
        self.opener = build_opener(NoRedirect())

    def fetch(self, path: str, method="GET", headers=None, data=None, cap=1024 * 1024, params=None):
        args = {"beijingDate": self.date, **(params or {})}
        req = Request(self.base + path + "?" + urlencode(args), data=data, method=method,
                      headers={**(headers or {}), "Authorization": "Bearer " + self.token, "User-Agent": USER_AGENT})
        with self.opener.open(req, timeout=30) as res:
            raw = res.read(cap + 1)
            if len(raw) > cap:
                raise Failure("too_large")
            return raw, res.headers

    def pending(self, after: int, limit: int):
        data, _ = self.fetch("/api/collector/image-variants/pending", params={"afterId": after, "limit": limit})
        result = json.loads(data)
        if result.get("beijingDate") != self.date or not isinstance(result.get("items"), list):
            raise Failure("verification")
        return result

    def retry_cleanup(self):
        # Only previously authorized original deletion followups can be processed.
        data, _ = self.fetch('/api/collector/image-variants/cleanup-retry', method='POST', data=b'', params={'dueOnly': 1})
        return json.loads(data)

    def source(self, image_id: int):
        try:
            data, headers = self.fetch(f"/api/collector/image-variants/{image_id}/source", cap=MAX_BYTES)
        except HTTPError as exc:
            if exc.code in (404, 409):
                raise Failure("source_missing", exc.code, "source") from None
            raise Failure("network", exc.code, "source") from None
        digest = headers.get("x-original-sha256", "")
        if not HEX.fullmatch(digest) or not data or sha256(data).hexdigest() != digest:
            raise Failure("source_hash")
        length = headers.get("Content-Length")
        if length is not None and (not length.isdecimal() or int(length) != len(data)):
            raise Failure("source_hash")
        return data, digest

    def upload(self, image_id: int, original_sha: str, copy: Encoded):
        headers = {"Content-Type": "image/webp", "x-original-sha256": original_sha, "x-variant-sha256": copy.sha,
                   "x-variant-byte-size": str(len(copy.data)), "x-source-width": str(copy.width),
                   "x-source-height": str(copy.height), "x-source-frames": str(copy.frames),
                   "x-variant-encoder": ENCODER}
        try:
            data, _ = self.fetch(f"/api/collector/image-variants/{image_id}/webp90", method="PUT",
                                 headers=headers, data=copy.data)
        except HTTPError as exc:
            raise Failure("upload", exc.code, "upload") from None
        value = json.loads(data)
        if (value.get("variantStatus") != "ready" or value.get("sha256") != copy.sha
                or value.get("byteSize") != len(copy.data) or value.get("width") != copy.width
                or value.get("height") != copy.height or value.get("frames") != copy.frames):
            raise Failure("verification")

    def failure(self, image_id: int, code: str):
        try:
            self.fetch(f"/api/collector/image-variants/{image_id}/retry", method="POST",
                       headers={"x-variant-error": code}, data=b"")
        except HTTPError as exc:
            # Only numeric status; do not print URL, token, or response body.
            print(f"Retry note not recorded for image {image_id}: HTTP {exc.code}", file=sys.stderr)
        except Exception:
            print(f"Retry note not recorded for image {image_id}", file=sys.stderr)


def run(api: Api, max_images: int, max_seconds: int, image_ids: list[int] | None = None, automatic=False):
    deadline = time.monotonic() + max_seconds
    totals = {"attempted": 0, "ready": 0, "failed": 0, "sourceBytes": 0, "variantBytes": 0}
    failures = []
    cursor = 0
    if automatic:
        try:
            cleanup=api.retry_cleanup()
            print('Derivative cleanup retry: '+json.dumps(cleanup,separators=(',',':')))
        except HTTPError as exc:
            print(f'Derivative cleanup retry deferred: HTTP {exc.code}',file=sys.stderr)
        except Exception:
            print('Derivative cleanup retry deferred.',file=sys.stderr)
    queue = [(i, None, None) for i in image_ids] if image_ids else []
    more = not image_ids
    while totals["attempted"] < max_images and time.monotonic() < deadline:
        if not queue:
            if not more:
                break
            try:
                result = api.pending(cursor, min(30, max_images - totals["attempted"]))
            except HTTPError as exc:
                # During main merge before the protected Preview deployment,
                # the optional existing-collector step must not break collection.
                if automatic and exc.code in (404, 405) and not totals["attempted"]:
                    print("Compression API not deployed; optional step skipped.")
                    return totals
                raise Failure("network", exc.code, "pending") from None
            more = result.get("hasMore") is True
            next_cursor = result.get("nextAfterId", cursor)
            if not isinstance(next_cursor, int) or next_cursor < cursor or (more and next_cursor == cursor):
                raise Failure("verification")
            queue = [(row.get("id"), row.get("sha256"), row.get("byteSize")) for row in result["items"]]
            if any(type(i) is not int or i <= cursor or not HEX.fullmatch(digest or "") or type(size) is not int
                   or not 0 < size <= MAX_BYTES for i, digest, size in queue):
                raise Failure("verification")
            if queue and (queue[-1][0] != next_cursor or [i for i, _, _ in queue] != sorted(set(i for i, _, _ in queue))):
                raise Failure("verification")
            cursor = next_cursor
            if not queue:
                break
        image_id, expected_sha, expected_size = queue.pop(0)
        totals["attempted"] += 1
        try:
            original, source_sha = api.source(image_id)
            if (expected_sha is not None and expected_sha != source_sha) or (expected_size is not None and expected_size != len(original)):
                raise Failure("source_hash")
            copy = encode_webp90(original)
            api.upload(image_id, source_sha, copy)
            totals["ready"] += 1
            totals["sourceBytes"] += len(original)
            totals["variantBytes"] += len(copy.data)
        except Failure as exc:
            totals["failed"] += 1
            failures.append({"imageId": image_id, **exc.detail()})
            api.failure(image_id, exc.code)
        except (URLError, TimeoutError, OSError, ValueError):
            totals["failed"] += 1
            failures.append({"imageId": image_id, "reason": "network"})
            api.failure(image_id, "network")
    totals["failures"] = failures
    totals["hasMore"] = bool(queue or more)
    print(json.dumps(totals, separators=(",", ":")))
    return totals


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--date", default=os.environ.get("VARIANT_BEIJING_DATE") or datetime.now(timezone(timedelta(hours=8))).date().isoformat())
    p.add_argument("--max-images", type=int, default=int(os.environ.get("VARIANT_MAX_IMAGES", "30")))
    p.add_argument("--max-seconds", type=int, default=120)
    p.add_argument("--ids", default=os.environ.get("VARIANT_IMAGE_IDS", ""))
    p.add_argument("--automatic", action="store_true")
    args = p.parse_args()
    try:
        if pillow_version != "12.3.0" or not features.check("webp"):
            raise RuntimeError("pinned Pillow WebP encoder unavailable")
        if datetime.strptime(args.date, "%Y-%m-%d").date().isoformat() != args.date:
            raise ValueError("invalid Beijing date")
        ids = [int(x) for x in args.ids.split(",") if x] if args.ids else None
        if not 1 <= args.max_images <= 400 or not 1 <= args.max_seconds <= 900 or (ids is not None and
                (not ids or len(ids) > args.max_images or len(ids) != len(set(ids)) or any(i <= 0 or i > 2**53-1 for i in ids))):
            raise ValueError("invalid image limit or ids")
        api = Api(os.environ.get("COLLECTOR_API_BASE_URL", ""), os.environ.get("COLLECTOR_INGEST_TOKEN", ""), args.date)
        totals = run(api, args.max_images, args.max_seconds, ids, args.automatic)
        if totals["failed"] or (ids is not None and totals["ready"] != len(ids)):
            return 1
        # Manual bulk verification should not silently report a complete backfill
        # when the configured limit/time window left additional pending IDs.
        if not args.automatic and totals.get("hasMore") and totals["attempted"] < args.max_images:
            return 1
        return 0
    except Exception as exc:
        detail = exc.detail() if isinstance(exc, Failure) else {"reason": type(exc).__name__}
        print("Compression runner stopped: " + json.dumps(detail, separators=(",", ":")), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
