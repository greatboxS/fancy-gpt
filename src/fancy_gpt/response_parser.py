from __future__ import annotations

import json
import re
from typing import Any


def _strip_code_fence(text: str) -> str:
    stripped = text.strip()
    if not stripped.startswith("```"):
        return stripped
    lines = stripped.splitlines()
    if lines and lines[0].startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].strip() == "```":
        lines = lines[:-1]
    return "\n".join(lines).strip()


def _next_unquoted_object(text: str, start: int) -> int | None:
    """Find the next object opener outside strings and top-level arrays."""
    in_string = False
    escaped = False
    array_depth = 0
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "[":
            array_depth += 1
        elif char == "]" and array_depth:
            array_depth -= 1
        elif char == "{" and array_depth == 0:
            return index
    return None


def _balanced_object_end(text: str, start: int) -> int | None:
    """Return the end of one brace-balanced object, respecting JSON strings."""
    depth = 0
    in_string = False
    escaped = False
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return index + 1
            if depth < 0:
                return None
    return None


def _parse_one_embedded_object(text: str) -> dict[str, Any]:
    """Extract one unambiguous JSON object from surrounding prose."""
    decoder = json.JSONDecoder(strict=False)
    candidates: list[dict[str, Any]] = []
    cursor = 0
    while (start := _next_unquoted_object(text, cursor)) is not None:
        balanced_end = _balanced_object_end(text, start)
        if balanced_end is None:
            raise ValueError("model response contains a truncated JSON object")
        try:
            value, parsed_end = decoder.raw_decode(text, start)
        except json.JSONDecodeError:
            # Balanced placeholders in prose are not response objects.
            cursor = balanced_end
            continue
        if not isinstance(value, dict):
            cursor = max(balanced_end, parsed_end)
            continue
        candidates.append(value)
        if len(candidates) > 1:
            raise ValueError("model response contains multiple JSON objects")
        cursor = max(balanced_end, parsed_end)
    if len(candidates) != 1:
        raise ValueError("model response must contain one unambiguous JSON object")
    return candidates[0]


def parse_json_object(raw_text: str) -> dict[str, Any]:
    """Parse one JSON object, optionally wrapped by prose or a code fence.

    Exact JSON is preferred. If the page/model adds a short introduction or
    trailing explanation, one unambiguous object may still be extracted.
    Multiple objects, truncated outer objects, arrays, and ambiguous content
    fail closed. Literal newlines captured inside string values are tolerated
    because browser DOM text can preserve visual wrapping verbatim.
    """
    text = _strip_code_fence(raw_text)
    try:
        value = json.loads(text, strict=False)
    except json.JSONDecodeError:
        return _parse_one_embedded_object(text)
    if not isinstance(value, dict):
        raise ValueError("model response must be one JSON object")
    return value


_FENCE = re.compile(
    r"^[ \t]*```[ \t]*(?P<info>[^\n`]*)\n(?P<body>.*?)^[ \t]*```[ \t]*$",
    re.DOTALL | re.MULTILINE,
)
_VERBATIM_INFO = re.compile(r"^fancygpt[:\s]+(?P<id>[A-Za-z0-9._\-]+)$", re.IGNORECASE)


def split_verbatim_blocks(raw_text: str) -> tuple[str, dict[str, str]]:
    """Separate fenced verbatim blocks from the JSON document.

    Source code cannot travel inside a JSON string. The model would have to
    escape every quote, backslash and newline in the file it is editing, and it
    reliably gets that wrong: one unescaped `"` from the edited code invalidates
    the entire response.

    Code therefore travels beside the JSON in its own fenced block, tagged with
    an id the JSON refers to:

        ```fancygpt:E1-OLD
        def alpha():
            return 1
        ```

    A fence is used rather than a custom sentinel because the response is read
    back out of the rendered ChatGPT DOM. Markdown renders a fence as
    `<pre><code>`, whose `innerText` preserves leading whitespace exactly, while
    an inline sentinel is rewrapped by the renderer and arrives mangled --
    losing precisely the indentation that makes source code correct.
    """
    fences = list(_FENCE.finditer(raw_text))
    if not fences:
        return _split_scraped_blocks(raw_text)

    blocks: dict[str, str] = {}
    document_fences: list[str] = []
    outside: list[str] = []
    cursor = 0
    for match in fences:
        info = match.group("info").strip()
        named = _VERBATIM_INFO.match(info)
        outside.append(raw_text[cursor:match.start()])
        if named:
            block_id = named.group("id")
            if block_id in blocks:
                raise ValueError(f"duplicate verbatim block id: {block_id}")
            body = match.group("body")
            blocks[block_id] = body[:-1] if body.endswith("\n") else body
        else:
            # A plain or ```json fence carries the document itself.
            document_fences.append(match.group("body"))
        cursor = match.end()
    outside.append(raw_text[cursor:])

    if document_fences:
        # Prose around a fenced answer is commentary, not part of the document.
        return "\n".join(document_fences), blocks
    return "".join(outside), blocks


_SCRAPED_LABEL = re.compile(r"^[ \t]*fancygpt[:\s]+(?P<id>[A-Za-z0-9._\-]+)[ \t]*$", re.IGNORECASE)


def _split_scraped_blocks(raw_text: str) -> tuple[str, dict[str, str]]:
    """Recover fenced blocks after the browser has already rendered them.

    The response is read from the rendered page, where a fence is a `<pre>`
    element: `innerText` returns the block's contents with indentation intact
    but without the surrounding backticks, leaving the info string behind as a
    bare line. So the delimiters we wrote are gone and the labels are all that
    survive -- a block simply runs until the next label or the end of the text.
    """
    lines = raw_text.splitlines()
    marks = [(i, m.group("id")) for i, line in enumerate(lines) if (m := _SCRAPED_LABEL.match(line))]
    if not marks:
        return raw_text, {}

    blocks: dict[str, str] = {}
    for position, (index, block_id) in enumerate(marks):
        end = marks[position + 1][0] if position + 1 < len(marks) else len(lines)
        if block_id in blocks:
            raise ValueError(f"duplicate verbatim block id: {block_id}")
        blocks[block_id] = "\n".join(lines[index + 1:end])
    document = "\n".join(lines[:marks[0][0]])
    # A rendered ```json fence leaves its language label as a bare first line.
    document = re.sub(r"^[ \t]*json[ \t]*\n", "", document.strip(), count=1, flags=re.IGNORECASE)
    return document, blocks


def parse_json_object_with_blocks(raw_text: str) -> tuple[dict[str, Any], dict[str, str]]:
    document, blocks = split_verbatim_blocks(raw_text)
    return parse_json_object(document), blocks
