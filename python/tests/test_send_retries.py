"""Exercise the SDK's actual retry loop without sending mail."""

import httpx
import pytest
from agentmail import AgentMail
from agentmail.core import ApiError

from agentmail_toolkit.tools import tools


@pytest.fixture(params=["send_message", "reply_to_message", "forward_message"])
def outbound(request):
    tool = next(t for t in tools if t.name == request.param)
    args = {"inbox_id": "sender@example.com", "text": "hi"}
    if tool.name != "send_message":
        args["message_id"] = "msg_1"
    if tool.name != "reply_to_message":
        args["to"] = ["recipient@example.com"]
    return tool, args


@pytest.fixture
def gateway():
    requests = []

    def handle(request):
        requests.append(request)
        # The first POST may have succeeded before the gateway failed.
        if len(requests) == 1:
            return httpx.Response(502, text="upstream error")
        return httpx.Response(200, json={"message_id": "msg_1", "thread_id": "th_1"})

    with httpx.Client(transport=httpx.MockTransport(handle)) as http:
        yield AgentMail(api_key="test", httpx_client=http), requests


def test_uncertain_send_surfaces_error_without_retry(outbound, gateway):
    tool, args = outbound
    client, requests = gateway
    with pytest.raises(ApiError) as error:
        tool.func(client, args)
    assert error.value.status_code == 502
    assert len(requests) == 1
    assert "Idempotency-Key" not in requests[0].headers


def test_key_survives_schema_and_sdk_retry(outbound, gateway):
    tool, args = outbound
    client, requests = gateway
    args["idempotency_key"] = "order-42"
    parsed = tool.params_schema.model_validate(args).model_dump(exclude_unset=True)
    result = tool.func(client, parsed)
    assert result.message_id == "msg_1"
    assert [r.headers.get("Idempotency-Key") for r in requests] == ["order-42"] * 2
    assert requests[0].content == requests[1].content
    assert b"order-42" not in requests[0].content
    assert parsed == args


@pytest.mark.parametrize("key", ["", " ", "bad\nkey", 42])
def test_invalid_raw_key_never_reaches_sdk(mock_client, key):
    from agentmail_toolkit.functions import send_message

    with pytest.raises(ValueError):
        send_message(mock_client, {"inbox_id": "in_1", "idempotency_key": key})
    mock_client.inboxes.messages.send.assert_not_called()


def test_null_key_disables_retries(mock_client):
    from agentmail_toolkit.functions import send_message

    send_message(mock_client, {"inbox_id": "in_1", "idempotency_key": None})
    kwargs = mock_client.inboxes.messages.send.call_args.kwargs
    assert kwargs["request_options"]["max_retries"] == 0
