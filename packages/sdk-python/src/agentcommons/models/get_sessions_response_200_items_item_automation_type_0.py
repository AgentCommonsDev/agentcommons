from typing import Literal

GetSessionsResponse200ItemsItemAutomationType0 = Literal["marked", "no_turn", "spawned"]

GET_SESSIONS_RESPONSE_200_ITEMS_ITEM_AUTOMATION_TYPE_0_VALUES: set[
    GetSessionsResponse200ItemsItemAutomationType0
] = {
    "marked",
    "no_turn",
    "spawned",
}


def check_get_sessions_response_200_items_item_automation_type_0(
    value: str,
) -> GetSessionsResponse200ItemsItemAutomationType0:
    if value in GET_SESSIONS_RESPONSE_200_ITEMS_ITEM_AUTOMATION_TYPE_0_VALUES:
        return value
    raise TypeError(
        f"Unexpected value {value!r}. Expected one of {GET_SESSIONS_RESPONSE_200_ITEMS_ITEM_AUTOMATION_TYPE_0_VALUES!r}"
    )
