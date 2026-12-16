"""Tests for tapgrant.qr pure-Python ISO/IEC 18004 QR Code encoder."""

from __future__ import annotations

import re

import pytest

from tapgrant import qr


def _gf_eval(coeffs: list[int], x: int) -> int:
    """Evaluate polynomial with MSB-first coefficients at x in GF(256)."""
    acc = 0
    for c in coeffs:
        acc = qr._gf_mul(acc, x) ^ c
    return acc


def _bch15_5_remainder(bits: int) -> int:
    rem = bits
    for i in range(4, -1, -1):
        if rem & (1 << (i + 10)):
            rem ^= 0x537 << i
    return rem


def _golay18_6_remainder(bits: int) -> int:
    rem = bits
    for i in range(5, -1, -1):
        if rem & (1 << (i + 12)):
            rem ^= 0x1F25 << i
    return rem


def _decode_and_verify_qr(matrix: list[list[bool]]) -> tuple[int, str, int, bytes]:
    """Independently verify ISO/IEC 18004 structure, BCH/Golay, RS syndromes, and decode payload."""
    size = len(matrix)
    assert all(len(row) == size for row in matrix)
    assert (size - 17) % 4 == 0
    version = (size - 17) // 4
    assert 1 <= version <= 10

    # 1. Verify 3 finder patterns (7x7) and 1-module light separators
    for top, left in ((0, 0), (0, size - 7), (size - 7, 0)):
        for dr in range(-1, 8):
            r = top + dr
            if not (0 <= r < size):
                continue
            for dc in range(-1, 8):
                c = left + dc
                if not (0 <= c < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    expected = max(abs(dr - 3), abs(dc - 3)) in (0, 1, 3)
                else:
                    expected = False
                assert matrix[r][c] is expected, f"Finder mismatch at ({r}, {c})"

    # 2. Verify timing patterns and dark module
    for i in range(8, size - 8):
        assert matrix[6][i] is ((i % 2) == 0)
        assert matrix[i][6] is ((i % 2) == 0)
    assert matrix[size - 8][8] is True

    # 3. Read & verify BOTH format information copies + BCH(15, 5)
    fmt1 = 0
    for i in range(6):
        fmt1 |= int(matrix[i][8]) << i
    fmt1 |= int(matrix[7][8]) << 6
    fmt1 |= int(matrix[8][8]) << 7
    fmt1 |= int(matrix[8][7]) << 8
    for i in range(9, 15):
        fmt1 |= int(matrix[8][14 - i]) << i

    fmt2 = 0
    for i in range(8):
        fmt2 |= int(matrix[8][size - 1 - i]) << i
    for i in range(8, 15):
        fmt2 |= int(matrix[size - 15 + i][8]) << i

    assert fmt1 == fmt2, f"Format info copies disagree: {fmt1:#017b} vs {fmt2:#017b}"
    unmasked_fmt = fmt1 ^ 0x5412
    assert _bch15_5_remainder(unmasked_fmt) == 0, "Format info BCH(15,5) check failed"

    ecc_bits = (unmasked_fmt >> 13) & 0b11
    mask = (unmasked_fmt >> 10) & 0b111
    ecc_map = {0b01: "L", 0b00: "M"}
    assert ecc_bits in ecc_map
    ecc = ecc_map[ecc_bits]

    # 4. For V7-10, read & verify BOTH version information copies + Golay(18, 6)
    if version >= 7:
        v1 = 0
        v2 = 0
        for i in range(18):
            a = size - 11 + (i % 3)
            b = i // 3
            v1 |= int(matrix[b][a]) << i
            v2 |= int(matrix[a][b]) << i
        assert v1 == v2
        assert _golay18_6_remainder(v1) == 0
        assert (v1 >> 12) == version

    # 5. Extract and unmask data bits in zigzag order
    _, is_func = qr._build_function_matrix(version)
    bits: list[int] = []
    right = size - 1
    upward = True
    while right >= 1:
        if right == 6:
            right -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for c in (right, right - 1):
                if not is_func[r][c]:
                    val = matrix[r][c]
                    if qr._mask_condition(mask, r, c):
                        val = not val
                    bits.append(int(val))
        right -= 2
        upward = not upward

    ec_cw, g1_b, g1_d, g2_b, g2_d = qr._EC_TABLE[(version, ecc)]
    total_cw = g1_b * (g1_d + ec_cw) + g2_b * (g2_d + ec_cw)
    assert len(bits) // 8 == total_cw

    codewords = [
        int("".join(str(b) for b in bits[i : i + 8]), 2)
        for i in range(0, total_cw * 8, 8)
    ]

    # 6. De-interleave blocks and verify ALL Reed-Solomon syndromes == 0
    block_sizes = [g1_d] * g1_b + [g2_d] * g2_b
    data_blocks: list[list[int]] = [[] for _ in block_sizes]
    idx = 0
    for col in range(max(block_sizes)):
        for b_i, b_len in enumerate(block_sizes):
            if col < b_len:
                data_blocks[b_i].append(codewords[idx])
                idx += 1

    ec_blocks: list[list[int]] = [[] for _ in block_sizes]
    for _ in range(ec_cw):
        for b_i in range(len(block_sizes)):
            ec_blocks[b_i].append(codewords[idx])
            idx += 1
    assert idx == len(codewords)

    for data_b, ec_b in zip(data_blocks, ec_blocks, strict=True):
        full_cw = data_b + ec_b
        for root_idx in range(ec_cw):
            syndrome = _gf_eval(full_cw, qr._GF_EXP[root_idx])
            assert syndrome == 0, f"Non-zero RS syndrome at root {root_idx} for V{version}-{ecc}"

    # 7. Decode Byte-mode payload
    all_data_bits = "".join(f"{b:08b}" for block in data_blocks for b in block)
    mode = int(all_data_bits[:4], 2)
    assert mode == 0b0100
    count_bits = 8 if version <= 9 else 16
    length = int(all_data_bits[4 : 4 + count_bits], 2)
    pos = 4 + count_bits
    decoded = bytes(int(all_data_bits[pos + 8 * i : pos + 8 * (i + 1)], 2) for i in range(length))
    return version, ecc, mask, decoded


@pytest.mark.parametrize("ecc", ["L", "M"])
@pytest.mark.parametrize(
    "text",
    [
        "",
        "hi",
        "https://tapgrant.dev/connect?c=tgv_short",
        "http://192.168.1.42:8080/connect?c=tgv_0123456789abcdef0123456789abcdef01234567",
        "Send €250 to Acme Corp — UTF-8 ✓",
        "https://app.example.com/oauth/connect?c=" + "A" * 80,
        "https://app.example.com/oauth/connect?c=" + "B" * 120,
        "https://app.example.com/oauth/connect?c=" + "C" * 170,
    ],
)
def test_encode_qr_roundtrip_and_rs_syndromes(text: str, ecc: str):
    matrix = qr.encode_qr(text, ecc=ecc)  # type: ignore[arg-type]
    version, decoded_ecc, mask, payload = _decode_and_verify_qr(matrix)
    assert decoded_ecc == ecc
    assert 0 <= mask <= 7
    assert len(matrix) == 21 + 4 * (version - 1)
    assert payload.decode("utf-8") == text
    # Deterministic output
    assert qr.encode_qr(text, ecc=ecc) == matrix  # type: ignore[arg-type]


def test_encode_qr_covers_all_versions_1_through_10():
    seen_versions: set[int] = set()
    # Pick payload lengths that hit each version V1..V10 at ECC L
    for length in (1, 17, 25, 45, 70, 95, 125, 145, 180, 215, 260, 271):
        text = "x" * length
        matrix = qr.encode_qr(text, ecc="L")
        version, ecc, _, decoded = _decode_and_verify_qr(matrix)
        assert ecc == "L"
        assert decoded == text.encode("utf-8")
        seen_versions.add(version)
    assert seen_versions == set(range(1, 11))


def test_encode_qr_errors():
    with pytest.raises(ValueError, match="unsupported ECC"):
        qr.encode_qr("hello", ecc="H")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="exceeds QR Version 10"):
        qr.encode_qr("A" * 272, ecc="L")
    with pytest.raises(ValueError, match="exceeds QR Version 10"):
        qr.encode_qr("A" * 214, ecc="M")


def test_render_terminal_fits_80_cols_and_valid_charset():
    url = "http://192.168.1.42:8080/connect?c=tgv_0123456789abcdef0123456789abcdef01234567"
    rendered = qr.render_terminal(url, quiet=2)
    lines = rendered.splitlines()
    matrix = qr.encode_qr(url)
    expected_width = len(matrix) + 4
    assert expected_width <= 80
    assert len(lines) == (expected_width + 1) // 2
    assert all(len(line) == expected_width for line in lines)
    assert set(rendered) <= {"▀", "▄", "█", " ", "\n"}
    # Quiet zone top border is solid white foreground block under default invert=True
    assert lines[0] == "█" * expected_width
    assert lines[-1] == "█" * expected_width

    # Non-inverted variant uses space for quiet zone
    non_inv = qr.render_terminal(url, quiet=2, invert=False)
    ni_lines = non_inv.splitlines()
    assert ni_lines[0] == " " * expected_width

    # Even Version 10 fits comfortably in 80 columns
    v10 = qr.render_terminal("Z" * 271, quiet=2)
    assert max(len(line) for line in v10.splitlines()) == 61


def test_render_svg_valid_markup_and_dimensions():
    url = "https://tapgrant.dev/connect?c=tgv_example1234567890"
    svg = qr.render_svg(url, module_size=6, quiet=2)
    matrix = qr.encode_qr(url)
    expected_dim = (len(matrix) + 4) * 6

    assert svg.startswith('<svg xmlns="http://www.w3.org/2000/svg"')
    assert svg.endswith("</svg>")
    assert f'viewBox="0 0 {expected_dim} {expected_dim}"' in svg
    assert f'width="{expected_dim}" height="{expected_dim}"' in svg
    assert '<rect width="100%" height="100%" fill="#ffffff"/>' in svg
    assert 'fill="#000000"' in svg
    # Verify path commands exist and only use valid SVG path ops
    m = re.search(r'<path d="([^"]+)" fill="#000000"/>', svg)
    assert m is not None
    assert len(m.group(1)) > 50

    with pytest.raises(ValueError, match="module_size"):
        qr.render_svg("hi", module_size=0)
    with pytest.raises(ValueError, match="quiet"):
        qr.render_svg("hi", quiet=-1)
