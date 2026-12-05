from typing import Literal

GetSessionsAutomated = Literal["exclude", "include", "only"]

GET_SESSIONS_AUTOMATED_VALUES: set[GetSessionsAutomated] = {
    "exclude",
    "include",
    "only",
}


def check_get_sessions_automated(value: str) -> GetSessionsAutomated:
    if value in GET_SESSIONS_AUTOMATED_VALUES:
        return value
    raise TypeError(
        f"Unexpected value {value!r}. Expected one of {GET_SESSIONS_AUTOMATED_VALUES!r}"
    )
