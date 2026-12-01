from typing import Literal

PostIngestBodyHarness = Literal[
    "ANTIGRAVITY", "CLAUDE_CODE", "CODEX", "GEMINI_CLI", "OPENCODE", "PI"
]

POST_INGEST_BODY_HARNESS_VALUES: set[PostIngestBodyHarness] = {
    "ANTIGRAVITY",
    "CLAUDE_CODE",
    "CODEX",
    "GEMINI_CLI",
    "OPENCODE",
    "PI",
}


def check_post_ingest_body_harness(value: str) -> PostIngestBodyHarness:
    if value in POST_INGEST_BODY_HARNESS_VALUES:
        return value
    raise TypeError(
        f"Unexpected value {value!r}. Expected one of {POST_INGEST_BODY_HARNESS_VALUES!r}"
    )
