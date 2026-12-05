from typing import Literal

GetSessionsIdSimilarResponse200SessionsItemAutomationType0 = Literal[
    "marked", "no_turn", "spawned"
]

GET_SESSIONS_ID_SIMILAR_RESPONSE_200_SESSIONS_ITEM_AUTOMATION_TYPE_0_VALUES: set[
    GetSessionsIdSimilarResponse200SessionsItemAutomationType0
] = {
    "marked",
    "no_turn",
    "spawned",
}


def check_get_sessions_id_similar_response_200_sessions_item_automation_type_0(
    value: str,
) -> GetSessionsIdSimilarResponse200SessionsItemAutomationType0:
    if (
        value
        in GET_SESSIONS_ID_SIMILAR_RESPONSE_200_SESSIONS_ITEM_AUTOMATION_TYPE_0_VALUES
    ):
        return value
    raise TypeError(
        f"Unexpected value {value!r}. Expected one of {GET_SESSIONS_ID_SIMILAR_RESPONSE_200_SESSIONS_ITEM_AUTOMATION_TYPE_0_VALUES!r}"
    )
