import pytest

from fancy_gpt.response_parser import parse_json_object


def test_parses_plain_json_object():
    assert parse_json_object('{"a": 1}') == {"a": 1}


def test_strips_code_fence():
    raw = ' ```json\n{"a": 1}\n``` '
    assert parse_json_object(raw) == {"a": 1}


def test_strips_bare_code_fence():
    raw = '```\n{"a": 1}\n```'
    assert parse_json_object(raw) == {"a": 1}


def test_rejects_truncated_json():
    with pytest.raises(ValueError, match="truncated JSON object"):
        parse_json_object('{"intent": ["consult"],')


def test_rejects_non_object_json():
    with pytest.raises(ValueError, match="one JSON object"):
        parse_json_object("[1, 2, 3]")


def test_accepts_one_json_object_wrapped_in_prose_and_a_fence():
    raw = 'Sure, here is the result:\n```json\n{"a": 1}\n```\nThat is the complete result.'
    assert parse_json_object(raw) == {"a": 1}


@pytest.mark.parametrize("raw", ['[{"a": 1}]', 'Result: [{"a": 1}]'])
def test_does_not_extract_an_object_from_a_json_array(raw: str) -> None:
    with pytest.raises(ValueError, match="JSON object"):
        parse_json_object(raw)


def test_accepts_one_inline_json_object_after_prose():
    assert parse_json_object('Result: {"a": 1}') == {"a": 1}


def test_skips_balanced_non_json_placeholders_before_the_object():
    assert parse_json_object('Use "{placeholder}" in the docs. Result: {"a": 1}') == {"a": 1}


def test_rejects_multiple_embedded_json_objects():
    with pytest.raises(ValueError, match="multiple JSON objects"):
        parse_json_object('First: {"a": 1}\nSecond: {"b": 2}')


def test_does_not_salvage_inner_object_from_truncated_outer_object():
    with pytest.raises(ValueError, match="truncated JSON object"):
        parse_json_object('{"outer": {"inner": 1}')


def test_tolerates_literal_newline_inside_string_value():
    # Browser innerText can preserve a visual line break inside a JSON string.
    raw = '{"url": "https://example.com/very/long/path/that/wrapped\n"}'
    assert parse_json_object(raw) == {"url": "https://example.com/very/long/path/that/wrapped\n"}
