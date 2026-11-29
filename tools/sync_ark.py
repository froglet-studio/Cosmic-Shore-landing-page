#!/usr/bin/env python3
"""
sync_ark.py - writes assets/hypersea/ark.glb.gz, the Ark the Voyages page draws (js/ark3d.js), from the game's own files.

The Ark every voyage draws is the round Ark (Cosmic Shore, Docs/VesselModels/ArkRound.md; since 2026-11-25). This reads
what the game reads and nothing else:

  Assets/_Models/Vessel Models/ArkRound.fbx        the hull: every polygon, its slot, its ArkKind vertex colour
                                                   (red = kind / 4, green = the panel tone) and the bone it rides
  Assets/_Models/Vessel Models/ArkRound.rig.json   the sockets (one live prism each, in its tier and size), the
                                                   turning parts (spins), the eight engine streams (trails), the reactor
  Assets/_SO_Assets/Toys/ArkRoundModel.asset       the collar's idle spin and the streams' seconds, alpha and end width
  Assets/_Models/OmniCrystalExport1_8-21-25.fbx    the game's omni crystal, sized to the reactor the way ArkModel does
  Assets/_SO_Assets/Color Palettes/NocturneColorSetSO.asset   the prism tiers, trail pairs, danger and the omni CTA
                                                   (the same colour set fleet-codex/fleet.json reads)

The GLB (gzipped: the page inflates it) holds one node per turning part (hull, deck.0..4, gate.0/1, pods, ring.0/1, omni.ring, engine.0..7), each one
mesh whose _ARK attribute says what every corner is (kind, tone, prism-face uv). The page turns each node about the nose
axis at its rig speed and lays the streams from the rig's trail points. The rig, the timings and the palette ride in the
asset's extras, so the page has one file to fetch.

Frame: the game's model space (x right, y up, z the nose) with x mirrored, so a right-handed WebGL camera sees the
Ark the way the game does. Angles turn sign with the mirror; the page undoes it.

    python3 tools/sync_ark.py --game ../Cosmic-Shore            # writes assets/hypersea/ark.glb.gz
    python3 tools/sync_ark.py --game ../Cosmic-Shore --check    # fails if the committed file is stale
"""

import argparse
import gzip
import json
import math
import os
import re
import struct
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'assets', 'hypersea', 'ark.glb.gz')

FBX = 'Assets/_Models/Vessel Models/ArkRound.fbx'
RIG = 'Assets/_Models/Vessel Models/ArkRound.rig.json'
DEF = 'Assets/_SO_Assets/Toys/ArkRoundModel.asset'
CRYSTAL = 'Assets/_Models/OmniCrystalExport1_8-21-25.fbx'
PALETTE = 'Assets/_SO_Assets/Color Palettes/NocturneColorSetSO.asset'

# what a corner is, in _ARK.x * 16 (the hull shader's kinds 0-4, then what the page adds)
HULL, PANEL, STEEL, DARK, TRIM, GLASS, ENGINE, PRISM, SHIELDED, SUPER, DANGER, CRYSTAL_K = range(12)
TIER_KIND = {'prism': PRISM, 'shielded': SHIELDED, 'supershielded': SUPER, 'danger': DANGER}
SLOT_KIND = {2: GLASS, 3: ENGINE}          # Window, Engine; Domain and Body keep the vertex colour's kind


def fbx_objects(path, game):
    sys.path.insert(0, os.path.join(game, 'Tools', 'Build'))
    import fbx_binary as F
    nodes, _, _ = F.read(path)
    top = {n.name: n for n in nodes}
    return top['Objects'], top.get('Connections')


def arr(node, name):
    return node.first(name).props[0][1]


def unity(v):
    """FBX file (zup preset) -> Unity model space: (x, z, y)."""
    return np.stack([v[..., 0], v[..., 2], v[..., 1]], axis=-1)


def gl(v):
    """Unity model space -> the page's right-handed frame (x mirrored)."""
    v = np.asarray(v, dtype=np.float64)
    return v * np.array([-1.0, 1.0, 1.0])


def hull_parts(game):
    objs, conns = fbx_objects(os.path.join(game, FBX), game)
    geo = [c for c in objs.children if c.name == 'Geometry' and c.props[2][1] == b'Mesh'][0]
    V = unity(np.array(arr(geo, 'Vertices'), dtype=np.float64).reshape(-1, 3))
    pvi = np.array(arr(geo, 'PolygonVertexIndex'), dtype=np.int64)
    le = {c.name: c for c in geo.children if c.name.startswith('LayerElement')}
    N = unity(np.array(arr(le['LayerElementNormal'], 'Normals'), dtype=np.float64).reshape(-1, 3))
    NI = np.array(arr(le['LayerElementNormal'], 'NormalsIndex'), dtype=np.int64)
    C = np.array(arr(le['LayerElementColor'], 'Colors'), dtype=np.float64).reshape(-1, 4)
    CI = np.array(arr(le['LayerElementColor'], 'ColorIndex'), dtype=np.int64)
    MAT = np.array(arr(le['LayerElementMaterial'], 'Materials'), dtype=np.int64)

    # the bone each vertex rides: its heaviest cluster (the round Ark is skinned rigidly)
    ids = {c.props[0][1]: c for c in objs.children}
    parent = {}
    for c in conns.children:
        if c.name == 'C' and c.props[0][1] == b'OO':
            parent.setdefault(c.props[2][1], []).append(c.props[1][1])
    bone_of = np.full(len(V), 'hull', dtype=object)
    best = np.zeros(len(V))
    for d in objs.children:
        if d.name != 'Deformer' or d.props[2][1] != b'Cluster':
            continue
        model = [ids[k] for k in parent.get(d.props[0][1], []) if k in ids and ids[k].name == 'Model']
        if not model or d.first('Indexes') is None:
            continue
        name = model[0].props[1][1].split(b'\x00')[0].decode()
        idx = np.array(arr(d, 'Indexes'), dtype=np.int64)
        w = np.array(arr(d, 'Weights'), dtype=np.float64)
        take = w > best[idx]
        best[idx[take]] = w[take]
        bone_of[idx[take]] = name

    parts = {}
    start, poly = 0, 0
    ends = np.nonzero(pvi < 0)[0]
    for end in ends:
        corners = list(range(start, end + 1))
        vids = [int(pvi[k]) if pvi[k] >= 0 else int(~pvi[k]) for k in corners]
        slot = int(MAT[poly]) if len(MAT) > 1 else int(MAT[0])
        bone = bone_of[vids[0]]
        part = parts.setdefault(bone, {'key': {}, 'pos': [], 'nrm': [], 'ark': [], 'idx': []})
        local = []
        for k, vid in zip(corners, vids):
            ni, ci = int(NI[k]), int(CI[k])
            key = (vid, ni, ci, slot)
            at = part['key'].get(key)
            if at is None:
                col = C[ci]
                kind = SLOT_KIND.get(slot, int(round(col[0] * 4)))
                at = len(part['pos'])
                part['key'][key] = at
                part['pos'].append(V[vid])
                part['nrm'].append(N[ni])
                part['ark'].append((kind, col[1], 0.5, 0.5))
            local.append(at)
        for i in range(1, len(local) - 1):
            part['idx'] += [local[0], local[i], local[i + 1]]
        start = end + 1
        poly += 1
    return parts


def add_box(part, centre, right, up, fwd, size, kind):
    """One block prism: a box whose corners carry their face uv, so the page draws the block's lit edge."""
    c = np.asarray(centre, dtype=np.float64)
    ax = [np.asarray(right) * size[0] / 2, np.asarray(up) * size[1] / 2, np.asarray(fwd) * size[2] / 2]
    for a in range(3):
        b, d = (a + 1) % 3, (a + 2) % 3
        for sgn in (1, -1):
            n = ax[a] / (np.linalg.norm(ax[a]) or 1) * sgn
            base = len(part['pos'])
            for (u, v) in ((0, 0), (1, 0), (1, 1), (0, 1)):
                part['pos'].append(c + ax[a] * sgn + ax[b] * (2 * u - 1) + ax[d] * (2 * v - 1))
                part['nrm'].append(n)
                part['ark'].append((kind, 1.0, u, v))
            part['idx'] += [base, base + 1, base + 2, base, base + 2, base + 3]


def prisms(parts, rig):
    for s in rig['sockets']:
        part = parts.setdefault(s['bone'], {'key': {}, 'pos': [], 'nrm': [], 'ark': [], 'idx': []})
        f = np.array(s['forward'], dtype=np.float64)
        u = np.array(s['up'], dtype=np.float64)
        r = np.cross(u, f)                          # Unity is left-handed: right = up x forward
        add_box(part, s['position'], r, u, f, s['size'], TIER_KIND[s['tier']])


def crystal(parts, rig, game):
    objs, _ = fbx_objects(os.path.join(game, CRYSTAL), game)
    geo = [c for c in objs.children if c.name == 'Geometry'][0]
    V = unity(np.array(arr(geo, 'Vertices'), dtype=np.float64).reshape(-1, 3))
    pvi = np.array(arr(geo, 'PolygonVertexIndex'), dtype=np.int64)
    lo, hi = V.min(0), V.max(0)
    V = (V - (lo + hi) / 2) * (rig['reactorRadius'] / max((hi - lo) / 2))
    head = np.array([b for b in rig_bones(rig) if b['bone'] == 'omni.ring'][0]['head'])
    part = parts.setdefault('omni.ring', {'key': {}, 'pos': [], 'nrm': [], 'ark': [], 'idx': []})
    start = 0
    for end in np.nonzero(pvi < 0)[0]:
        vids = [int(pvi[k]) if pvi[k] >= 0 else int(~pvi[k]) for k in range(start, end + 1)]
        p = [V[i] + head for i in vids]
        n = np.cross(p[1] - p[0], p[2] - p[0])
        n = n / (np.linalg.norm(n) or 1)
        base = len(part['pos'])
        for q in p:
            part['pos'].append(q)
            part['nrm'].append(n)
            part['ark'].append((CRYSTAL_K, 1.0, 0.5, 0.5))
        for i in range(1, len(p) - 1):
            part['idx'] += [base, base + i, base + i + 1]
        start = end + 1


def rig_bones(rig):
    """The rig table lists the engines; the spinning bones' heads are on the nose axis, at the FBX's rest."""
    return rig.get('_heads', [])


def bone_heads(game):
    objs, conns = fbx_objects(os.path.join(game, FBX), game)
    out = []
    for m in objs.children:
        if m.name != 'Model' or m.props[2][1] != b'LimbNode':
            continue
        name = m.props[1][1].split(b'\x00')[0].decode()
        t = [0, 0, 0]
        p70 = m.first('Properties70')
        for p in (p70.children if p70 else []):
            if p.props[0][1] == b'Lcl Translation':
                t = [p.props[4][1], p.props[5][1], p.props[6][1]]
        out.append({'bone': name, 'head': list(unity(np.array(t, dtype=np.float64)))})
    return out


def scalar(text, key):
    m = re.search(r'^\s*' + key + r':\s*([-\d.eE]+)', text, re.M)
    return float(m.group(1))


def colour(block, key):
    m = re.search(r'^\s*' + key + r': \{r: ([-\d.eE]+), g: ([-\d.eE]+), b: ([-\d.eE]+)', block, re.M)
    return [round(float(x), 5) for x in m.groups()]


def palette(game):
    """The colour set's linear (HDR) values; the page encodes them for the screen."""
    text = open(os.path.join(game, PALETTE), encoding='utf-8').read()
    out = {}
    for dom in ('Jade', 'Ruby', 'Gold'):
        m = re.search(r'^  ' + dom + r'Colors:\n((?:    .*\n)+)', text, re.M)
        b = m.group(1)
        out[dom] = {
            'prism': [colour(b, 'OutsideBlockColor'), colour(b, 'InsideBlockColor')],
            'shielded': [colour(b, 'ShieldedOutsideBlockColor'), colour(b, 'ShieldedInsideBlockColor')],
            'supershielded': [colour(b, 'SuperShieldedOutsideBlockColor'), colour(b, 'SuperShieldedInsideBlockColor')],
            'trail': [colour(b, 'TrailCoreColor'), colour(b, 'TrailHighlightColor')],
        }
    env = re.search(r'^  EnvironmentColors:\n((?:    .*\n)+)', text, re.M).group(1)
    return {'domains': out, 'danger': colour(env, 'Danger'), 'cta': [colour(env, 'BrightCTA'), colour(env, 'DarkCTA')]}


def build(game):
    rig = json.load(open(os.path.join(game, RIG), encoding='utf-8'))
    heads = {b['bone']: b['head'] for b in bone_heads(game)}
    rig['_heads'] = [{'bone': k, 'head': v} for k, v in heads.items()]
    parts = hull_parts(game)
    prisms(parts, rig)
    crystal(parts, rig, game)
    d = open(os.path.join(game, DEF), encoding='utf-8').read()

    order = ['hull'] + sorted(k for k in parts if k != 'hull')
    spins = {s['bone']: s for s in rig['spins']}
    engines = {b['bone']: b for b in rig['bones']}
    bins, views, accs, meshes, gnodes = bytearray(), [], [], [], []

    def view(data, target):
        while len(bins) % 4:
            bins.append(0)
        views.append({'buffer': 0, 'byteOffset': len(bins), 'byteLength': len(data), 'target': target})
        bins.extend(data)
        return len(views) - 1

    for name in order:
        p = parts[name]
        pos = gl(np.array(p['pos'])).astype(np.float32)
        nrm = gl(np.array(p['nrm']))
        nrm = nrm / np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
        nrm = np.clip(np.round(nrm * 127), -127, 127).astype(np.int8)
        nrm = np.concatenate([nrm, np.zeros((len(nrm), 1), np.int8)], axis=1)      # 4-byte aligned
        ark = np.array(p['ark'], dtype=np.float64)
        ark = np.stack([ark[:, 0] * 16, ark[:, 1] * 255, ark[:, 2] * 255, ark[:, 3] * 255], axis=1)
        ark = np.clip(np.round(ark), 0, 255).astype(np.uint8)
        idx = np.array(p['idx'], dtype=np.uint32)
        # the mirror flips the winding; swap two corners so the fronts stay fronts
        idx = idx.reshape(-1, 3)[:, [0, 2, 1]].reshape(-1)
        big = len(pos) > 65535
        idx = idx.astype(np.uint32 if big else np.uint16)
        a0 = len(accs)
        accs += [
            {'bufferView': view(pos.tobytes(), 34962), 'componentType': 5126, 'count': len(pos), 'type': 'VEC3',
             'min': [float(x) for x in pos.min(0)], 'max': [float(x) for x in pos.max(0)]},
            {'bufferView': view(nrm.tobytes(), 34962), 'componentType': 5120, 'normalized': True, 'count': len(nrm), 'type': 'VEC4'},
            {'bufferView': view(ark.tobytes(), 34962), 'componentType': 5121, 'count': len(ark), 'type': 'VEC4'},
            {'bufferView': view(idx.tobytes(), 34963), 'componentType': 5125 if big else 5123, 'count': len(idx), 'type': 'SCALAR'},
        ]
        meshes.append({'name': name, 'primitives': [{'attributes': {'POSITION': a0, '_NORMAL8': a0 + 1, '_ARK': a0 + 2},
                                                     'indices': a0 + 3}]})
        extras = {}
        if name in spins:
            s = spins[name]
            # the mirror turns every angle round
            extras['spin'] = {'axis': [float(x) for x in gl(s['axis'])], 'degreesPerSecond': -s['degreesPerSecond']}
        if name == 'omni.ring':
            extras['spin'] = {'axis': [0.0, 0.0, 1.0], 'degreesPerSecond': -scalar(d, 'collarSpinIdle')}
        if name in engines:
            e = engines[name]
            # a quaternion under the x mirror: (x, -y, -z, w)
            extras['takes'] = {k: [e[k][0], -e[k][1], -e[k][2], e[k][3]]
                               for k in ('pitchUp', 'pitchDown', 'yawLeft', 'yawRight', 'rollLeft', 'rollRight')}
        node = {'name': name, 'mesh': len(meshes) - 1}
        if name in heads:
            node['extras'] = dict(extras, head=[float(x) for x in gl(heads[name])])
        elif extras:
            node['extras'] = extras
        gnodes.append(node)

    extras = {
        'source': 'Cosmic Shore ' + FBX + ' + ' + os.path.basename(RIG) + ' (tools/sync_ark.py)',
        'kinds': ['hull', 'panel', 'steel', 'dark', 'trim', 'glass', 'engine', 'prism', 'shielded', 'supershielded',
                  'danger', 'crystal'],
        'noseToJets': rig['noseToJets'],
        'trails': [{'bone': t['bone'], 'position': [float(x) for x in gl(t['position'])], 'width': t['width']} for t in rig['trails']],
        'trailSeconds': scalar(d, 'engineTrailSeconds'),
        'trailAlpha': scalar(d, 'engineTrailAlpha'),
        'trailEndWidth': scalar(d, 'engineTrailEndWidth'),
        'swell': {k: scalar(d, k) for k in ('SwellHeave', 'SwellRoll', 'SwellPitch', 'SwellPeriod', 'WeaveYaw', 'WeavePitch')},
        'palette': palette(game),
    }
    gltf = {
        'asset': {'version': '2.0', 'generator': 'froglet tools/sync_ark.py', 'extras': extras},
        'scene': 0, 'scenes': [{'nodes': list(range(len(gnodes)))}], 'nodes': gnodes, 'meshes': meshes,
        'accessors': accs, 'bufferViews': views, 'buffers': [{'byteLength': len(bins)}],
    }
    js = json.dumps(gltf, separators=(',', ':')).encode()
    js += b' ' * ((4 - len(js) % 4) % 4)
    while len(bins) % 4:
        bins.append(0)
    out = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(bins))
    out += struct.pack('<II', len(js), 0x4E4F534A) + js
    out += struct.pack('<II', len(bins), 0x004E4942) + bytes(bins)
    # gzipped (about a sixth of the size; GitHub Pages does not compress a .glb), with no timestamp so --check is exact
    return gzip.compress(out, 9, mtime=0), {k: len(parts[k]['pos']) for k in order}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[1])
    ap.add_argument('--game', default=os.path.join(HERE, '..', '..', 'Cosmic-Shore'), help='a Cosmic Shore checkout')
    ap.add_argument('--check', action='store_true', help='fail if assets/hypersea/ark.glb.gz is not what the game makes')
    a = ap.parse_args()
    data, counts = build(a.game)
    if a.check:
        same = os.path.exists(OUT) and open(OUT, 'rb').read() == data
        print('ark.glb.gz is current' if same else 'ark.glb.gz is STALE: run tools/sync_ark.py --game <Cosmic Shore>')
        sys.exit(0 if same else 1)
    with open(OUT, 'wb') as f:
        f.write(data)
    print('wrote %s, %.2f MB, %d parts, %d vertices' % (os.path.relpath(OUT), len(data) / 1e6, len(counts), sum(counts.values())))


if __name__ == '__main__':
    main()
