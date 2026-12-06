import os

def load_api_key() -> tuple[str | None, str | None]:
    key = os.environ.get("WXLINK_API_KEY", "").strip()
    return (key, "env:WXLINK_API_KEY") if key else (None, None)
