import io
from unittest.mock import patch

import docx

from agentmail_toolkit import functions


def test_get_attachment_extracts_real_docx(mock_client, make_attachment):
    document = docx.Document()
    document.add_paragraph("Invoice 1042")
    document.add_paragraph("Total due: 4200 EGP")
    buffer = io.BytesIO()
    document.save(buffer)
    file_bytes = buffer.getvalue()

    mock_client.inboxes.threads.get_attachment.return_value = make_attachment(
        download_url="https://example.com/invoice.docx", size=len(file_bytes)
    )

    with patch("agentmail_toolkit.functions.urlopen") as urlopen:
        urlopen.return_value.read.return_value = file_bytes
        result = functions.get_attachment(
            mock_client,
            {"inbox_id": "in_1", "thread_id": "th_1", "attachment_id": "att_1"},
        )

    text = result.model_dump().get("text") or ""
    assert "Invoice 1042" in text
    assert "Total due: 4200 EGP" in text
