#!/usr/bin/env python3
"""Build the compact orbital-catalog snapshot that powers the blog globe.

Inputs (downloaded from CelesTrak on the snapshot date):
  satcat.csv            https://celestrak.org/pub/satcat.csv
  gp-*.json             https://celestrak.org/NORAD/elements/gp.php?GROUP=<group>&FORMAT=json
                        (groups: active, fengyun-1c-debris, iridium-33-debris,
                         cosmos-2251-debris, cosmos-1408-debris)

Every object still in Earth orbit in the SATCAT is included. Objects with a
published element set use their real elements (semi-major axis, eccentricity,
inclination, RAAN, argument of perigee, mean anomaly) propagated by mean motion
to the snapshot epoch. The rest use their catalogued apogee, perigee and
inclination, with plane orientation and phase drawn from a seeded random
generator, because CelesTrak does not publish element sets for them.

Output, little-endian, structure of arrays:
  catalog-snapshot.bin  N x uint16 semi-major axis (km)
                        N x uint16 eccentricity * 65535
                        N x uint16 inclination  * 65535 / pi
                        N x uint16 RAAN         * 65535 / 2pi
                        N x uint16 arg. perigee * 65535 / 2pi
                        N x uint16 mean anomaly * 65535 / 2pi   (at epoch)
                        N x uint8  type (0 active payload, 1 inactive payload,
                                         2 rocket body, 3 debris)
  catalog-snapshot.json counts and provenance

Usage:
  python3 build_snapshot.py <input_dir> <output_dir> <epoch ISO8601, e.g. 2026-12-01T00:00:00Z>
"""

from __future__ import annotations

import csv
import glob
import json
import math
import os
import random
import struct
import sys
from datetime import datetime, timezone

MU = 398600.4418  # km^3 / s^2
RE = 6378.137  # km
TWO_PI = 2 * math.pi


def parse_time(text: str) -> datetime:
    text = text.replace('Z', '')
    return datetime.fromisoformat(text).replace(tzinfo=timezone.utc)


def to_float(value: str):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def main(input_dir: str, output_dir: str, epoch_text: str) -> None:
    epoch = parse_time(epoch_text)
    rng = random.Random(20261201)

    gp: dict[int, dict] = {}
    active_ids: set[int] = set()
    for path in sorted(glob.glob(os.path.join(input_dir, 'gp-*.json'))):
        records = json.load(open(path))
        for record in records:
            norad = int(record['NORAD_CAT_ID'])
            gp[norad] = record
            if os.path.basename(path) == 'gp-active.json':
                active_ids.add(norad)

    rows = [
        row
        for row in csv.DictReader(open(os.path.join(input_dir, 'satcat.csv')))
        if not row['DECAY_DATE'] and row['ORBIT_CENTER'] == 'EA'
    ]

    fields: list[list[int]] = [[] for _ in range(7)]
    counts = {'active_payload': 0, 'inactive_payload': 0, 'rocket_body': 0, 'debris': 0}
    with_elements = 0
    skipped = 0

    for row in rows:
        norad = int(row['NORAD_CAT_ID'])
        object_type = row['OBJECT_TYPE']
        if norad in active_ids:
            type_code, key = 0, 'active_payload'
        elif object_type in ('PAY', 'UNK'):
            type_code, key = 1, 'inactive_payload'
        elif object_type == 'R/B':
            type_code, key = 2, 'rocket_body'
        else:
            type_code, key = 3, 'debris'

        record = gp.get(norad)
        if record:
            n_rad_s = float(record['MEAN_MOTION']) * TWO_PI / 86400.0
            a = (MU / n_rad_s**2) ** (1 / 3)
            e = float(record['ECCENTRICITY'])
            inc = math.radians(float(record['INCLINATION']))
            raan = math.radians(float(record['RA_OF_ASC_NODE']))
            argp = math.radians(float(record['ARG_OF_PERICENTER']))
            dt = (epoch - parse_time(record['EPOCH'])).total_seconds()
            mean_anomaly = (math.radians(float(record['MEAN_ANOMALY'])) + n_rad_s * dt) % TWO_PI
            with_elements += 1
        else:
            apogee, perigee, inc_deg = to_float(row['APOGEE']), to_float(row['PERIGEE']), to_float(row['INCLINATION'])
            if apogee is None or perigee is None or inc_deg is None:
                skipped += 1
                continue
            ra, rp = apogee + RE, perigee + RE
            a = (ra + rp) / 2
            e = (ra - rp) / (ra + rp)
            inc = math.radians(inc_deg)
            raan = rng.random() * TWO_PI
            argp = rng.random() * TWO_PI
            mean_anomaly = rng.random() * TWO_PI

        if not (RE < a < 65535) or not (0 <= e < 1):
            skipped += 1
            continue

        fields[0].append(round(a))
        fields[1].append(round(e * 65535))
        fields[2].append(round(inc / math.pi * 65535))
        fields[3].append(round((raan % TWO_PI) / TWO_PI * 65535))
        fields[4].append(round((argp % TWO_PI) / TWO_PI * 65535))
        fields[5].append(round(mean_anomaly / TWO_PI * 65535))
        fields[6].append(type_code)
        counts[key] += 1

    total = len(fields[0])
    os.makedirs(output_dir, exist_ok=True)
    with open(os.path.join(output_dir, 'catalog-snapshot.bin'), 'wb') as out:
        for column in fields[:6]:
            out.write(struct.pack(f'<{total}H', *column))
        out.write(struct.pack(f'<{total}B', *fields[6]))

    meta = {
        'epochUtc': epoch.strftime('%Y-%m-%dT%H:%M:%SZ'),
        'count': total,
        'counts': counts,
        'withPublishedElements': with_elements,
        'skipped': skipped,
        'layout': ['semiMajorAxisKm:u16', 'eccentricity:u16', 'inclination:u16', 'raan:u16', 'argPerigee:u16', 'meanAnomaly:u16', 'type:u8'],
        'sources': [
            {'label': 'CelesTrak SATCAT', 'url': 'https://celestrak.org/pub/satcat.csv'},
            {'label': 'CelesTrak GP element sets', 'url': 'https://celestrak.org/NORAD/elements/'},
        ],
    }
    with open(os.path.join(output_dir, 'catalog-snapshot.json'), 'w') as out:
        json.dump(meta, out, indent=2)
    print(json.dumps(meta, indent=2))


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3])
