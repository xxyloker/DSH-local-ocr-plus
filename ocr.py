import argparse
import asyncio
import os
import sys

from winrt.windows.globalization import Language
from winrt.windows.graphics.imaging import BitmapDecoder
from winrt.windows.media.ocr import OcrEngine
from winrt.windows.storage import FileAccessMode, StorageFile


def available_languages() -> list[str]:
    return [lang.language_tag for lang in OcrEngine.available_recognizer_languages]


def create_engine(language: str | None) -> OcrEngine:
    if language:
        engine = OcrEngine.try_create_from_language(Language(language))
        if engine is None:
            raise RuntimeError(
                f"OCR language unavailable: {language} (available: {', '.join(available_languages())})"
            )
        return engine

    engine = OcrEngine.try_create_from_user_profile_languages()
    if engine is not None:
        return engine

    languages = list(OcrEngine.available_recognizer_languages)
    if not languages:
        raise RuntimeError(
            "No Windows OCR language pack is installed. Add one in Windows Settings > Language."
        )
    return OcrEngine.try_create_from_language(languages[0])


async def ocr_image(path: str, language: str | None = None) -> str:
    abs_path = os.path.abspath(path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"image not found: {abs_path}")

    engine = create_engine(language)

    file = await StorageFile.get_file_from_path_async(abs_path)
    stream = await file.open_async(FileAccessMode.READ)
    decoder = await BitmapDecoder.create_async(stream)
    bitmap = await decoder.get_software_bitmap_async()

    result = await engine.recognize_async(bitmap)
    return "\n".join(line.text for line in result.lines)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description="Windows local OCR (Windows.Media.Ocr)")
    parser.add_argument("image", help="path to image file")
    parser.add_argument("-l", "--language", help="OCR language tag, e.g. zh-Hans-CN")
    args = parser.parse_args()

    try:
        text = asyncio.run(ocr_image(args.image, args.language))
    except Exception as exc:  # noqa: BLE001 - CLI boundary reports any OCR failure cleanly
        print(f"OCR failed: {exc}", file=sys.stderr)
        return 1

    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
