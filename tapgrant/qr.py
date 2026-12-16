"""Pure-Python zero-dependency QR Code encoder (ISO/IEC 18004, Versions 1–10).

Supports Byte mode with Error Correction Levels L and M, compact Unicode
half-block terminal rendering, and crisp inline SVG rendering.
"""

from __future__ import annotations

from typing import Literal

EccLevel = Literal["L", "M"]

# Format information ECC indicators (ISO/IEC 18004 Table 25)
_ECC_FORMAT_BITS: dict[str, int] = {
    "L": 0b01,
    "M": 0b00,
}

# Alignment pattern center coordinates for Versions 1–10 (ISO/IEC 18004 Annex E)
_ALIGNMENT_POSITIONS: dict[int, tuple[int, ...]] = {
    1: (),
    2: (6, 18),
    3: (6, 22),
    4: (6, 26),
    5: (6, 30),
    6: (6, 34),
    7: (6, 22, 38),
    8: (6, 24, 42),
    9: (6, 26, 46),
    10: (6, 28, 50),
}

# EC block structure per (version, ecc):
# (ec_codewords_per_block, group1_blocks, group1_data_cw, group2_blocks, group2_data_cw)
# Source: ISO/IEC 18004 Table 9.
_EC_TABLE: dict[tuple[int, str], tuple[int, int, int, int, int]] = {
    # Level L
    (1, "L"): (7, 1, 19, 0, 0),
    (2, "L"): (10, 1, 34, 0, 0),
    (3, "L"): (15, 1, 55, 0, 0),
    (4, "L"): (20, 1, 80, 0, 0),
    (5, "L"): (26, 1, 108, 0, 0),
    (6, "L"): (18, 2, 68, 0, 0),
    (7, "L"): (20, 2, 78, 0, 0),
    (8, "L"): (24, 2, 97, 0, 0),
    (9, "L"): (30, 2, 116, 0, 0),
    (10, "L"): (18, 2, 68, 2, 69),
    # Level M
    (1, "M"): (10, 1, 16, 0, 0),
    (2, "M"): (16, 1, 28, 0, 0),
    (3, "M"): (26, 1, 44, 0, 0),
    (4, "M"): (18, 2, 32, 0, 0),
    (5, "M"): (24, 2, 43, 0, 0),
    (6, "M"): (16, 4, 27, 0, 0),
    (7, "M"): (18, 4, 31, 0, 0),
    (8, "M"): (22, 2, 38, 2, 39),
    (9, "M"): (22, 3, 36, 2, 37),
    (10, "M"): (26, 4, 43, 1, 44),
}

# GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
_GF_EXP: list[int] = [0] * 512
_GF_LOG: list[int] = [0] * 256
_val = 1
for _i in range(255):
    _GF_EXP[_i] = _val
    _GF_LOG[_val] = _i
    _val <<= 1
    if _val & 0x100:
        _val ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]

_RS_GENERATORS: dict[int, list[int]] = {}


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator(degree: int) -> list[int]:
    cached = _RS_GENERATORS.get(degree)
    if cached is not None:
        return cached
    poly = [1]
    for i in range(degree):
        root = _GF_EXP[i]
        nxt = [0] * (len(poly) + 1)
        for j, coeff in enumerate(poly):
            nxt[j] ^= coeff
            nxt[j + 1] ^= _gf_mul(coeff, root)
        poly = nxt
    _RS_GENERATORS[degree] = poly
    return poly


def _rs_remainder(data: list[int], ec_count: int) -> list[int]:
    gen = _rs_generator(ec_count)
    rem = [0] * ec_count
    for byte in data:
        factor = byte ^ rem[0]
        rem = rem[1:] + [0]
        if factor:
            for i in range(ec_count):
                rem[i] ^= _gf_mul(gen[i + 1], factor)
    return rem


def _format_info_bits(ecc: str, mask: int) -> int:
    data = (_ECC_FORMAT_BITS[ecc] << 3) | mask
    rem = data << 10
    for i in range(4, -1, -1):
        if rem & (1 << (i + 10)):
            rem ^= 0x537 << i
    return ((data << 10) | rem) ^ 0x5412


def _version_info_bits(version: int) -> int:
    data = version << 12
    rem = data
    for i in range(5, -1, -1):
        if rem & (1 << (i + 12)):
            rem ^= 0x1F25 << i
    return data | rem


def _select_version(byte_len: int, ecc: str) -> int:
    for version in range(1, 11):
        _ec_cw, g1_b, g1_d, g2_b, g2_d = _EC_TABLE[(version, ecc)]
        total_data_cw = g1_b * g1_d + g2_b * g2_d
        count_bits = 8 if version <= 9 else 16
        max_bytes = (total_data_cw * 8 - 4 - count_bits) // 8
        if byte_len <= max_bytes:
            return version
    raise ValueError(f"payload of {byte_len} bytes exceeds QR Version 10 capacity at ECC level {ecc}")


def _encode_data_codewords(payload: bytes, version: int, ecc: str) -> list[int]:
    _ec_cw, g1_b, g1_d, g2_b, g2_d = _EC_TABLE[(version, ecc)]
    total_data_cw = g1_b * g1_d + g2_b * g2_d
    capacity_bits = total_data_cw * 8

    bits: list[int] = []

    def append_bits(value: int, count: int) -> None:
        for shift in range(count - 1, -1, -1):
            bits.append((value >> shift) & 1)

    # Byte mode indicator (0100)
    append_bits(0b0100, 4)
    # Character count indicator (8 bits for V1-9, 16 bits for V10+)
    append_bits(len(payload), 8 if version <= 9 else 16)
    # Payload bytes
    for byte in payload:
        append_bits(byte, 8)
    # Terminator (up to 4 zero bits)
    terminator = min(4, capacity_bits - len(bits))
    bits.extend([0] * terminator)
    # Pad to byte boundary
    if len(bits) % 8:
        bits.extend([0] * (8 - (len(bits) % 8)))

    codewords: list[int] = []
    for i in range(0, len(bits), 8):
        val = 0
        for b in bits[i : i + 8]:
            val = (val << 1) | b
        codewords.append(val)

    pad_cycle = (0xEC, 0x11)
    pad_idx = 0
    while len(codewords) < total_data_cw:
        codewords.append(pad_cycle[pad_idx & 1])
        pad_idx += 1
    return codewords


def _interleave_blocks(data_cw: list[int], version: int, ecc: str) -> list[int]:
    ec_cw, g1_b, g1_d, g2_b, g2_d = _EC_TABLE[(version, ecc)]
    data_blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []

    offset = 0
    for _ in range(g1_b):
        block = data_cw[offset : offset + g1_d]
        offset += g1_d
        data_blocks.append(block)
        ec_blocks.append(_rs_remainder(block, ec_cw))
    for _ in range(g2_b):
        block = data_cw[offset : offset + g2_d]
        offset += g2_d
        data_blocks.append(block)
        ec_blocks.append(_rs_remainder(block, ec_cw))

    out: list[int] = []
    max_data_len = max(len(b) for b in data_blocks)
    for i in range(max_data_len):
        for block in data_blocks:
            if i < len(block):
                out.append(block[i])
    for i in range(ec_cw):
        for block in ec_blocks:
            out.append(block[i])
    return out


def _build_function_matrix(version: int) -> tuple[list[list[bool]], list[list[bool]]]:
    size = 21 + 4 * (version - 1)
    matrix = [[False] * size for _ in range(size)]
    is_func = [[False] * size for _ in range(size)]

    def set_func(r: int, c: int, dark: bool) -> None:
        matrix[r][c] = dark
        is_func[r][c] = True

    # Finder patterns + 1-module white separators
    def draw_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            r = top + dr
            if not (0 <= r < size):
                continue
            for dc in range(-1, 8):
                c = left + dc
                if not (0 <= c < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    dist = max(abs(dr - 3), abs(dc - 3))
                    dark = dist in (0, 1, 3)
                else:
                    dark = False
                set_func(r, c, dark)

    draw_finder(0, 0)
    draw_finder(0, size - 7)
    draw_finder(size - 7, 0)

    # Timing patterns
    for i in range(8, size - 8):
        dark = (i % 2) == 0
        set_func(6, i, dark)
        set_func(i, 6, dark)

    # Alignment patterns
    centers = _ALIGNMENT_POSITIONS[version]
    for cr in centers:
        for cc in centers:
            if (cr < 9 and cc < 9) or (cr < 9 and cc >= size - 8) or (cr >= size - 8 and cc < 9):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = max(abs(dr), abs(dc)) in (0, 2)
                    set_func(cr + dr, cc + dc, dark)

    # Reserve format info cells
    for i in range(9):
        if i != 6:
            set_func(8, i, False)
            set_func(i, 8, False)
    for i in range(8):
        set_func(8, size - 1 - i, False)
        set_func(size - 1 - i, 8, False)
    # Dark module (always True at (4*version + 9, 8) == (size - 8, 8))
    set_func(size - 8, 8, True)

    # Version information blocks for Versions 7–10
    if version >= 7:
        ver_bits = _version_info_bits(version)
        for i in range(18):
            bit = bool((ver_bits >> i) & 1)
            a = size - 11 + (i % 3)
            b = i // 3
            set_func(b, a, bit)
            set_func(a, b, bit)

    return matrix, is_func


def _place_codewords(matrix: list[list[bool]], is_func: list[list[bool]], codewords: list[int]) -> None:
    size = len(matrix)
    bits: list[bool] = []
    for cw in codewords:
        for shift in range(7, -1, -1):
            bits.append(bool((cw >> shift) & 1))

    bit_idx = 0
    total_bits = len(bits)
    right = size - 1
    upward = True

    while right >= 1:
        if right == 6:
            right -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for c in (right, right - 1):
                if not is_func[r][c]:
                    matrix[r][c] = bits[bit_idx] if bit_idx < total_bits else False
                    bit_idx += 1
        right -= 2
        upward = not upward


def _mask_condition(mask: int, r: int, c: int) -> bool:
    if mask == 0:
        return (r + c) % 2 == 0
    if mask == 1:
        return r % 2 == 0
    if mask == 2:
        return c % 3 == 0
    if mask == 3:
        return (r + c) % 3 == 0
    if mask == 4:
        return ((r // 2) + (c // 3)) % 2 == 0
    if mask == 5:
        return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0


def _write_format_bits(matrix: list[list[bool]], ecc: str, mask: int) -> None:
    size = len(matrix)
    fmt = _format_info_bits(ecc, mask)

    # First copy around top-left finder
    for i in range(6):
        matrix[i][8] = bool((fmt >> i) & 1)
    matrix[7][8] = bool((fmt >> 6) & 1)
    matrix[8][8] = bool((fmt >> 7) & 1)
    matrix[8][7] = bool((fmt >> 8) & 1)
    for i in range(9, 15):
        matrix[8][14 - i] = bool((fmt >> i) & 1)

    # Second copy along top-right and bottom-left finders
    for i in range(8):
        matrix[8][size - 1 - i] = bool((fmt >> i) & 1)
    for i in range(8, 15):
        matrix[size - 15 + i][8] = bool((fmt >> i) & 1)


def _apply_mask(
    base: list[list[bool]],
    is_func: list[list[bool]],
    ecc: str,
    mask: int,
) -> list[list[bool]]:
    size = len(base)
    grid = [
        [
            (not base[r][c]) if (not is_func[r][c] and _mask_condition(mask, r, c)) else base[r][c]
            for c in range(size)
        ]
        for r in range(size)
    ]
    _write_format_bits(grid, ecc, mask)
    return grid


def _penalty_score(grid: list[list[bool]]) -> int:
    size = len(grid)
    penalty = 0

    # Rule 1: adjacent modules in row/column with same color (5+ in a row)
    for r in range(size):
        row = grid[r]
        run_color = row[0]
        run_len = 1
        for c in range(1, size):
            if row[c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    penalty += 3 + (run_len - 5)
                run_color = row[c]
                run_len = 1
        if run_len >= 5:
            penalty += 3 + (run_len - 5)

    for c in range(size):
        run_color = grid[0][c]
        run_len = 1
        for r in range(1, size):
            if grid[r][c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    penalty += 3 + (run_len - 5)
                run_color = grid[r][c]
                run_len = 1
        if run_len >= 5:
            penalty += 3 + (run_len - 5)

    # Rule 2: 2x2 blocks of same color
    for r in range(size - 1):
        row0 = grid[r]
        row1 = grid[r + 1]
        for c in range(size - 1):
            color = row0[c]
            if row0[c + 1] == color and row1[c] == color and row1[c + 1] == color:
                penalty += 3

    # Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
    pat_a = (True, False, True, True, True, False, True, False, False, False, False)
    pat_b = (False, False, False, False, True, False, True, True, True, False, True)
    for r in range(size):
        row_t = tuple(grid[r])
        for c in range(size - 10):
            window = row_t[c : c + 11]
            if window == pat_a or window == pat_b:
                penalty += 40
    for c in range(size):
        col_t = tuple(grid[r][c] for r in range(size))
        for r in range(size - 10):
            window = col_t[r : r + 11]
            if window == pat_a or window == pat_b:
                penalty += 40

    # Rule 4: balance of dark and light modules
    dark = sum(1 for row in grid for cell in row if cell)
    total = size * size
    k = abs(dark * 20 - total * 10) // total
    penalty += k * 10

    return penalty


def encode_qr(text: str, *, ecc: EccLevel = "L") -> list[list[bool]]:
    """Encode UTF-8 text into a QR Code matrix (Versions 1–10, Byte mode, ECC L/M).

    Returns a square ``list[list[bool]]`` where ``True`` is a dark module and
    ``False`` is a light module.
    """
    if ecc not in _ECC_FORMAT_BITS:
        raise ValueError(f"unsupported ECC level {ecc!r}; expected 'L' or 'M'")
    payload = text.encode("utf-8")
    version = _select_version(len(payload), ecc)
    data_cw = _encode_data_codewords(payload, version, ecc)
    final_cw = _interleave_blocks(data_cw, version, ecc)

    base, is_func = _build_function_matrix(version)
    _place_codewords(base, is_func, final_cw)

    best_grid: list[list[bool]] | None = None
    best_penalty = 10**9
    for mask in range(8):
        candidate = _apply_mask(base, is_func, ecc, mask)
        score = _penalty_score(candidate)
        if score < best_penalty:
            best_penalty = score
            best_grid = candidate

    assert best_grid is not None
    return best_grid


def render_terminal(text: str, *, quiet: int = 2, ecc: EccLevel = "L", invert: bool = True) -> str:
    """Render a compact half-block Unicode QR code suitable for 80-col terminals.

    By default ``invert=True`` draws light modules (and quiet zone) using the
    foreground block so dark-background terminals display a bright white quiet
    zone with dark QR modules that scans reliably on phone cameras.
    """
    if quiet < 0:
        raise ValueError("quiet must be non-negative")
    matrix = encode_qr(text, ecc=ecc)
    size = len(matrix)
    padded_size = size + 2 * quiet

    def is_fg(r: int, c: int) -> bool:
        if 0 <= r - quiet < size and 0 <= c - quiet < size:
            dark = matrix[r - quiet][c - quiet]
        else:
            dark = False
        return (not dark) if invert else dark

    lines: list[str] = []
    for r in range(0, padded_size, 2):
        chars: list[str] = []
        has_bottom = r + 1 < padded_size
        for c in range(padded_size):
            top = is_fg(r, c)
            bottom = is_fg(r + 1, c) if has_bottom else bool(invert)
            if top and bottom:
                chars.append("█")
            elif top:
                chars.append("▀")
            elif bottom:
                chars.append("▄")
            else:
                chars.append(" ")
        lines.append("".join(chars))
    return "\n".join(lines)


def render_svg(text: str, *, module_size: int = 6, quiet: int = 2, ecc: EccLevel = "L") -> str:
    """Render a crisp inline SVG QR code with white background and black modules."""
    if module_size <= 0:
        raise ValueError("module_size must be positive")
    if quiet < 0:
        raise ValueError("quiet must be non-negative")

    matrix = encode_qr(text, ecc=ecc)
    size = len(matrix)
    dim = (size + 2 * quiet) * module_size

    path_parts: list[str] = []
    for r, row in enumerate(matrix):
        y = (r + quiet) * module_size
        c = 0
        while c < size:
            if row[c]:
                start_c = c
                while c < size and row[c]:
                    c += 1
                x = (start_c + quiet) * module_size
                w = (c - start_c) * module_size
                path_parts.append(f"M{x},{y}h{w}v{module_size}h-{w}z")
            else:
                c += 1

    path_d = "".join(path_parts)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" '
        f'width="{dim}" height="{dim}" shape-rendering="crispEdges">'
        f'<rect width="100%" height="100%" fill="#ffffff"/>'
        f'<path d="{path_d}" fill="#000000"/>'
        f"</svg>"
    )


__all__ = ["EccLevel", "encode_qr", "render_svg", "render_terminal"]
