from __future__ import annotations

import datetime
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, TypeVar, cast
from uuid import UUID

from attrs import define as _attrs_define

from ..models.get_sessions_response_200_items_item_automation_type_0 import (
    GetSessionsResponse200ItemsItemAutomationType0,
    check_get_sessions_response_200_items_item_automation_type_0,
)
from ..models.get_sessions_response_200_items_item_harness import (
    GetSessionsResponse200ItemsItemHarness,
    check_get_sessions_response_200_items_item_harness,
)
from ..models.get_sessions_response_200_items_item_parent_relation_type_0 import (
    GetSessionsResponse200ItemsItemParentRelationType0,
    check_get_sessions_response_200_items_item_parent_relation_type_0,
)
from ..models.get_sessions_response_200_items_item_status import (
    GetSessionsResponse200ItemsItemStatus,
    check_get_sessions_response_200_items_item_status,
)
from ..models.get_sessions_response_200_items_item_visibility import (
    GetSessionsResponse200ItemsItemVisibility,
    check_get_sessions_response_200_items_item_visibility,
)
from ..types import UNSET, Unset

if TYPE_CHECKING:
    from ..models.get_sessions_response_200_items_item_children_item import (
        GetSessionsResponse200ItemsItemChildrenItem,
    )
    from ..models.get_sessions_response_200_items_item_parent_type_0 import (
        GetSessionsResponse200ItemsItemParentType0,
    )


T = TypeVar("T", bound="GetSessionsResponse200ItemsItem")


@_attrs_define
class GetSessionsResponse200ItemsItem:
    """
    Attributes:
        session_id (UUID): Primary key; every other view joins on it
        organization_id (str): Owning organization (already scoped)
        title (None | str): Saved name of the session, else its generated title or first typed prompt
        harness (GetSessionsResponse200ItemsItemHarness): Agent product: CLAUDE_CODE, CODEX, GEMINI_CLI, PI, ANTIGRAVITY
            or OPENCODE
        harness_version (None | str): Harness version, if reported
        entrypoint (None | str): How the harness was launched, if reported
        model (None | str): Primary model used
        models_used (list[str]): Every model seen in the session
        user_email (str): Email of the member who ran it
        by_teammate (bool): true when this session's author is another member of your organization Default: False.
        installation_hostname (str): Hostname of the capturing machine
        installation_id (UUID): Machine install that captured it; joins installations.installation_id
        repo_name (None | str): Repository name such as owner/repo; joins repos.repo_name
        repo_url (None | str): Remote URL of the repository
        branch (None | str): Git branch last observed in the session
        observed_branches (list[str]): Every distinct branch the session worked on, including switches; see
            session_observed_branches
        cwd_relative (None | str): cwd relative to repo_root
        start_commit (None | str): HEAD SHA at session start
        end_commit (None | str): HEAD SHA at session end
        started_at (datetime.datetime): When the session started (UTC)
        ended_at (datetime.datetime | None): When the session ended; NULL while active
        status (GetSessionsResponse200ItemsItemStatus): ACTIVE, ENDED or INACTIVE
        visibility (GetSessionsResponse200ItemsItemVisibility): PUBLIC or PRIVATE
        purged_at (datetime.datetime | None): When content was purged; NULL otherwise
        end_reason (None | str): Why the session ended, as the harness reported it
        message_count (int): Rows in messages for this session
        tool_call_count (int): Tool calls made
        input_tokens (None | str): Input tokens consumed
        output_tokens (None | str): Output tokens produced
        tools_used (list[str]): Distinct tool names called; see session_tools
        file_count (int): Files read, edited, written or deleted; see session_files
        observed_commit_count (int): Commits observed during the session
        observed_branch_count (int): Distinct branches the session worked on
        reuse_count (int): Later sessions that read this one; see session_reuse
        agentcommons_search_calls (int): search and sql calls credited to the session while active
        reuses_made (int): Distinct earlier sessions this one read through get; see reuse_edges
        agent_type (None | str): Subagent type when the session is a subagent
        automation (GetSessionsResponse200ItemsItemAutomationType0 | None): Why it counts as automated: marked (by its
            launcher), spawned (by a session) or no_turn (no model reply); else NULL
        parent_session_id (None | UUID): Parent session of a subagent, fork or spawned session
        parent_relation (GetSessionsResponse200ItemsItemParentRelationType0 | None): SUBAGENT, FORK or SPAWNED
        parent_tool_use_id (None | str): Parent tool_use_id of the call that spawned this child; NULL when unrecorded
        parent (GetSessionsResponse200ItemsItemParentType0 | None): Parent session when visible; null for a root session
        children (list[GetSessionsResponse200ItemsItemChildrenItem]): Up to 10 direct child sessions: subagents, forks
            and spawned runs
        child_count (int): Direct child sessions
        children_truncated (bool): True when more children exist than are listed
        truncated_fields (list[str]): Fields shortened to fit the response
        root_session_id (UUID): Top of this session's parent chain; equals session_id for a root session
        duration_seconds (float | None):
        last_activity_at (datetime.datetime):
        user_name (str | Unset): Display name of that member; present only in recall mode
        harness_session_id (str | Unset): Session id assigned by the harness; present only in recall mode
        files (list[str] | Unset): Up to 40 repository-relative paths this session touched, changed files first; present
            only in recall mode
        pull_requests (list[str] | Unset): Up to 50 pull requests linked in the session as org/repo#number, latest last;
            present only in recall mode
    """

    session_id: UUID
    organization_id: str
    title: None | str
    harness: GetSessionsResponse200ItemsItemHarness
    harness_version: None | str
    entrypoint: None | str
    model: None | str
    models_used: list[str]
    user_email: str
    installation_hostname: str
    installation_id: UUID
    repo_name: None | str
    repo_url: None | str
    branch: None | str
    observed_branches: list[str]
    cwd_relative: None | str
    start_commit: None | str
    end_commit: None | str
    started_at: datetime.datetime
    ended_at: datetime.datetime | None
    status: GetSessionsResponse200ItemsItemStatus
    visibility: GetSessionsResponse200ItemsItemVisibility
    purged_at: datetime.datetime | None
    end_reason: None | str
    message_count: int
    tool_call_count: int
    input_tokens: None | str
    output_tokens: None | str
    tools_used: list[str]
    file_count: int
    observed_commit_count: int
    observed_branch_count: int
    reuse_count: int
    agentcommons_search_calls: int
    reuses_made: int
    agent_type: None | str
    automation: GetSessionsResponse200ItemsItemAutomationType0 | None
    parent_session_id: None | UUID
    parent_relation: GetSessionsResponse200ItemsItemParentRelationType0 | None
    parent_tool_use_id: None | str
    parent: GetSessionsResponse200ItemsItemParentType0 | None
    children: list[GetSessionsResponse200ItemsItemChildrenItem]
    child_count: int
    children_truncated: bool
    truncated_fields: list[str]
    root_session_id: UUID
    duration_seconds: float | None
    last_activity_at: datetime.datetime
    by_teammate: bool = False
    user_name: str | Unset = UNSET
    harness_session_id: str | Unset = UNSET
    files: list[str] | Unset = UNSET
    pull_requests: list[str] | Unset = UNSET

    def to_dict(self) -> dict[str, Any]:
        from ..models.get_sessions_response_200_items_item_parent_type_0 import (
            GetSessionsResponse200ItemsItemParentType0,  # noqa: PLC0415
        )

        session_id = str(self.session_id)

        organization_id = self.organization_id

        title: None | str
        title = self.title

        harness: str = self.harness

        harness_version: None | str
        harness_version = self.harness_version

        entrypoint: None | str
        entrypoint = self.entrypoint

        model: None | str
        model = self.model

        models_used = self.models_used

        user_email = self.user_email

        by_teammate = self.by_teammate

        installation_hostname = self.installation_hostname

        installation_id = str(self.installation_id)

        repo_name: None | str
        repo_name = self.repo_name

        repo_url: None | str
        repo_url = self.repo_url

        branch: None | str
        branch = self.branch

        observed_branches = self.observed_branches

        cwd_relative: None | str
        cwd_relative = self.cwd_relative

        start_commit: None | str
        start_commit = self.start_commit

        end_commit: None | str
        end_commit = self.end_commit

        started_at = self.started_at.isoformat()

        ended_at: None | str
        if isinstance(self.ended_at, datetime.datetime):
            ended_at = self.ended_at.isoformat()
        else:
            ended_at = self.ended_at

        status: str = self.status

        visibility: str = self.visibility

        purged_at: None | str
        if isinstance(self.purged_at, datetime.datetime):
            purged_at = self.purged_at.isoformat()
        else:
            purged_at = self.purged_at

        end_reason: None | str
        end_reason = self.end_reason

        message_count = self.message_count

        tool_call_count = self.tool_call_count

        input_tokens: None | str
        input_tokens = self.input_tokens

        output_tokens: None | str
        output_tokens = self.output_tokens

        tools_used = self.tools_used

        file_count = self.file_count

        observed_commit_count = self.observed_commit_count

        observed_branch_count = self.observed_branch_count

        reuse_count = self.reuse_count

        agentcommons_search_calls = self.agentcommons_search_calls

        reuses_made = self.reuses_made

        agent_type: None | str
        agent_type = self.agent_type

        automation: None | str
        if isinstance(self.automation, str):
            automation = self.automation
        else:
            automation = self.automation

        parent_session_id: None | str
        if isinstance(self.parent_session_id, UUID):
            parent_session_id = str(self.parent_session_id)
        else:
            parent_session_id = self.parent_session_id

        parent_relation: None | str
        if isinstance(self.parent_relation, str):
            parent_relation = self.parent_relation
        else:
            parent_relation = self.parent_relation

        parent_tool_use_id: None | str
        parent_tool_use_id = self.parent_tool_use_id

        parent: dict[str, Any] | None
        if isinstance(self.parent, GetSessionsResponse200ItemsItemParentType0):
            parent = self.parent.to_dict()
        else:
            parent = self.parent

        children = []
        for children_item_data in self.children:
            children_item = children_item_data.to_dict()
            children.append(children_item)

        child_count = self.child_count

        children_truncated = self.children_truncated

        truncated_fields = self.truncated_fields

        root_session_id = str(self.root_session_id)

        duration_seconds: float | None
        duration_seconds = self.duration_seconds

        last_activity_at = self.last_activity_at.isoformat()

        user_name = self.user_name

        harness_session_id = self.harness_session_id

        files: list[str] | Unset = UNSET
        if not isinstance(self.files, Unset):
            files = self.files

        pull_requests: list[str] | Unset = UNSET
        if not isinstance(self.pull_requests, Unset):
            pull_requests = self.pull_requests

        field_dict: dict[str, Any] = {}

        field_dict.update(
            {
                "session_id": session_id,
                "organization_id": organization_id,
                "title": title,
                "harness": harness,
                "harness_version": harness_version,
                "entrypoint": entrypoint,
                "model": model,
                "models_used": models_used,
                "user_email": user_email,
                "by_teammate": by_teammate,
                "installation_hostname": installation_hostname,
                "installation_id": installation_id,
                "repo_name": repo_name,
                "repo_url": repo_url,
                "branch": branch,
                "observed_branches": observed_branches,
                "cwd_relative": cwd_relative,
                "start_commit": start_commit,
                "end_commit": end_commit,
                "started_at": started_at,
                "ended_at": ended_at,
                "status": status,
                "visibility": visibility,
                "purged_at": purged_at,
                "end_reason": end_reason,
                "message_count": message_count,
                "tool_call_count": tool_call_count,
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "tools_used": tools_used,
                "file_count": file_count,
                "observed_commit_count": observed_commit_count,
                "observed_branch_count": observed_branch_count,
                "reuse_count": reuse_count,
                "agentcommons_search_calls": agentcommons_search_calls,
                "reuses_made": reuses_made,
                "agent_type": agent_type,
                "automation": automation,
                "parent_session_id": parent_session_id,
                "parent_relation": parent_relation,
                "parent_tool_use_id": parent_tool_use_id,
                "parent": parent,
                "children": children,
                "child_count": child_count,
                "children_truncated": children_truncated,
                "truncated_fields": truncated_fields,
                "root_session_id": root_session_id,
                "duration_seconds": duration_seconds,
                "last_activity_at": last_activity_at,
            }
        )
        if user_name is not UNSET:
            field_dict["user_name"] = user_name
        if harness_session_id is not UNSET:
            field_dict["harness_session_id"] = harness_session_id
        if files is not UNSET:
            field_dict["files"] = files
        if pull_requests is not UNSET:
            field_dict["pull_requests"] = pull_requests

        return field_dict

    @classmethod
    def from_dict(cls: type[T], src_dict: Mapping[str, Any]) -> T:
        from ..models.get_sessions_response_200_items_item_children_item import (
            GetSessionsResponse200ItemsItemChildrenItem,  # noqa: PLC0415
        )
        from ..models.get_sessions_response_200_items_item_parent_type_0 import (
            GetSessionsResponse200ItemsItemParentType0,  # noqa: PLC0415
        )

        d = dict(src_dict)
        session_id = UUID(d.pop("session_id"))

        organization_id = d.pop("organization_id")

        def _parse_title(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        title = _parse_title(d.pop("title"))

        harness = check_get_sessions_response_200_items_item_harness(d.pop("harness"))

        def _parse_harness_version(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        harness_version = _parse_harness_version(d.pop("harness_version"))

        def _parse_entrypoint(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        entrypoint = _parse_entrypoint(d.pop("entrypoint"))

        def _parse_model(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        model = _parse_model(d.pop("model"))

        models_used = cast(list[str], d.pop("models_used"))

        user_email = d.pop("user_email")

        by_teammate = d.pop("by_teammate")

        installation_hostname = d.pop("installation_hostname")

        installation_id = UUID(d.pop("installation_id"))

        def _parse_repo_name(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        repo_name = _parse_repo_name(d.pop("repo_name"))

        def _parse_repo_url(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        repo_url = _parse_repo_url(d.pop("repo_url"))

        def _parse_branch(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        branch = _parse_branch(d.pop("branch"))

        observed_branches = cast(list[str], d.pop("observed_branches"))

        def _parse_cwd_relative(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        cwd_relative = _parse_cwd_relative(d.pop("cwd_relative"))

        def _parse_start_commit(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        start_commit = _parse_start_commit(d.pop("start_commit"))

        def _parse_end_commit(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        end_commit = _parse_end_commit(d.pop("end_commit"))

        started_at = datetime.datetime.fromisoformat(d.pop("started_at"))

        def _parse_ended_at(data: object) -> datetime.datetime | None:
            if data is None:
                return data
            try:
                if not isinstance(data, str):
                    raise TypeError()
                ended_at_type_0 = datetime.datetime.fromisoformat(data)

                return ended_at_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(datetime.datetime | None, data)

        ended_at = _parse_ended_at(d.pop("ended_at"))

        status = check_get_sessions_response_200_items_item_status(d.pop("status"))

        visibility = check_get_sessions_response_200_items_item_visibility(
            d.pop("visibility")
        )

        def _parse_purged_at(data: object) -> datetime.datetime | None:
            if data is None:
                return data
            try:
                if not isinstance(data, str):
                    raise TypeError()
                purged_at_type_0 = datetime.datetime.fromisoformat(data)

                return purged_at_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(datetime.datetime | None, data)

        purged_at = _parse_purged_at(d.pop("purged_at"))

        def _parse_end_reason(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        end_reason = _parse_end_reason(d.pop("end_reason"))

        message_count = d.pop("message_count")

        tool_call_count = d.pop("tool_call_count")

        def _parse_input_tokens(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        input_tokens = _parse_input_tokens(d.pop("input_tokens"))

        def _parse_output_tokens(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        output_tokens = _parse_output_tokens(d.pop("output_tokens"))

        tools_used = cast(list[str], d.pop("tools_used"))

        file_count = d.pop("file_count")

        observed_commit_count = d.pop("observed_commit_count")

        observed_branch_count = d.pop("observed_branch_count")

        reuse_count = d.pop("reuse_count")

        agentcommons_search_calls = d.pop("agentcommons_search_calls")

        reuses_made = d.pop("reuses_made")

        def _parse_agent_type(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        agent_type = _parse_agent_type(d.pop("agent_type"))

        def _parse_automation(
            data: object,
        ) -> GetSessionsResponse200ItemsItemAutomationType0 | None:
            if data is None:
                return data
            try:
                if not isinstance(data, str):
                    raise TypeError()
                automation_type_0 = (
                    check_get_sessions_response_200_items_item_automation_type_0(data)
                )

                return automation_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(GetSessionsResponse200ItemsItemAutomationType0 | None, data)

        automation = _parse_automation(d.pop("automation"))

        def _parse_parent_session_id(data: object) -> None | UUID:
            if data is None:
                return data
            try:
                if not isinstance(data, str):
                    raise TypeError()
                parent_session_id_type_0 = UUID(data)

                return parent_session_id_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(None | UUID, data)

        parent_session_id = _parse_parent_session_id(d.pop("parent_session_id"))

        def _parse_parent_relation(
            data: object,
        ) -> GetSessionsResponse200ItemsItemParentRelationType0 | None:
            if data is None:
                return data
            try:
                if not isinstance(data, str):
                    raise TypeError()
                parent_relation_type_0 = (
                    check_get_sessions_response_200_items_item_parent_relation_type_0(
                        data
                    )
                )

                return parent_relation_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(GetSessionsResponse200ItemsItemParentRelationType0 | None, data)

        parent_relation = _parse_parent_relation(d.pop("parent_relation"))

        def _parse_parent_tool_use_id(data: object) -> None | str:
            if data is None:
                return data
            return cast(None | str, data)

        parent_tool_use_id = _parse_parent_tool_use_id(d.pop("parent_tool_use_id"))

        def _parse_parent(
            data: object,
        ) -> GetSessionsResponse200ItemsItemParentType0 | None:
            if data is None:
                return data
            try:
                if not isinstance(data, dict):
                    raise TypeError()
                parent_type_0 = GetSessionsResponse200ItemsItemParentType0.from_dict(
                    data
                )

                return parent_type_0
            except (TypeError, ValueError, AttributeError, KeyError):
                pass
            return cast(GetSessionsResponse200ItemsItemParentType0 | None, data)

        parent = _parse_parent(d.pop("parent"))

        children = []
        _children = d.pop("children")
        for children_item_data in _children:
            children_item = GetSessionsResponse200ItemsItemChildrenItem.from_dict(
                children_item_data
            )

            children.append(children_item)

        child_count = d.pop("child_count")

        children_truncated = d.pop("children_truncated")

        truncated_fields = cast(list[str], d.pop("truncated_fields"))

        root_session_id = UUID(d.pop("root_session_id"))

        def _parse_duration_seconds(data: object) -> float | None:
            if data is None:
                return data
            return cast(float | None, data)

        duration_seconds = _parse_duration_seconds(d.pop("duration_seconds"))

        last_activity_at = datetime.datetime.fromisoformat(d.pop("last_activity_at"))

        user_name = d.pop("user_name", UNSET)

        harness_session_id = d.pop("harness_session_id", UNSET)

        files = cast(list[str], d.pop("files", UNSET))

        pull_requests = cast(list[str], d.pop("pull_requests", UNSET))

        get_sessions_response_200_items_item = cls(
            session_id=session_id,
            organization_id=organization_id,
            title=title,
            harness=harness,
            harness_version=harness_version,
            entrypoint=entrypoint,
            model=model,
            models_used=models_used,
            user_email=user_email,
            by_teammate=by_teammate,
            installation_hostname=installation_hostname,
            installation_id=installation_id,
            repo_name=repo_name,
            repo_url=repo_url,
            branch=branch,
            observed_branches=observed_branches,
            cwd_relative=cwd_relative,
            start_commit=start_commit,
            end_commit=end_commit,
            started_at=started_at,
            ended_at=ended_at,
            status=status,
            visibility=visibility,
            purged_at=purged_at,
            end_reason=end_reason,
            message_count=message_count,
            tool_call_count=tool_call_count,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            tools_used=tools_used,
            file_count=file_count,
            observed_commit_count=observed_commit_count,
            observed_branch_count=observed_branch_count,
            reuse_count=reuse_count,
            agentcommons_search_calls=agentcommons_search_calls,
            reuses_made=reuses_made,
            agent_type=agent_type,
            automation=automation,
            parent_session_id=parent_session_id,
            parent_relation=parent_relation,
            parent_tool_use_id=parent_tool_use_id,
            parent=parent,
            children=children,
            child_count=child_count,
            children_truncated=children_truncated,
            truncated_fields=truncated_fields,
            root_session_id=root_session_id,
            duration_seconds=duration_seconds,
            last_activity_at=last_activity_at,
            user_name=user_name,
            harness_session_id=harness_session_id,
            files=files,
            pull_requests=pull_requests,
        )

        return get_sessions_response_200_items_item
