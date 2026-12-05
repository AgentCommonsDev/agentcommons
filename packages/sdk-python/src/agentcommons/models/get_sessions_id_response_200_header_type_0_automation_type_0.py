from typing import Literal

GetSessionsIdResponse200HeaderType0AutomationType0 = Literal[
    "marked", "no_turn", "spawned"
]

GET_SESSIONS_ID_RESPONSE_200_HEADER_TYPE_0_AUTOMATION_TYPE_0_VALUES: set[
    GetSessionsIdResponse200HeaderType0AutomationType0
] = {
    "marked",
    "no_turn",
    "spawned",
}


def check_get_sessions_id_response_200_header_type_0_automation_type_0(
    value: str,
) -> GetSessionsIdResponse200HeaderType0AutomationType0:
    if value in GET_SESSIONS_ID_RESPONSE_200_HEADER_TYPE_0_AUTOMATION_TYPE_0_VALUES:
        return value
    raise TypeError(
        f"Unexpected value {value!r}. Expected one of {GET_SESSIONS_ID_RESPONSE_200_HEADER_TYPE_0_AUTOMATION_TYPE_0_VALUES!r}"
    )
