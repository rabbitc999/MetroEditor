// @ts-nocheck
// 移植自 city-and-metro/js/netlayout.js（线路示意图排版 v3.x，MIT）。
// 按常见地铁图做法：线路只走水平、竖直和 45° 斜线，保留实际方位、走向与站距比例。
// 输入 lay（站点 + 站间边 + 线路）与净网坐标（net.stations[sid] = {x, y}），输出 sid → [x, y] 排版坐标。
// 另附 via（站对 → 折点数组，画线经过）等属性。

'use strict';
const DIRS = [];
for (let k = 0; k < 8; k++) {
  const a = (k * Math.PI) / 4;
  DIRS.push([Math.round(Math.cos(a) * 1e9) / 1e9, Math.round(Math.sin(a) * 1e9) / 1e9]);
}
const Q = Math.PI / 4;
const angDiff = function (a, b) {
  let d = Math.abs(a - b) % (2 * Math.PI);
  return d > Math.PI ? 2 * Math.PI - d : d;
};
const octDiff = function (a, b) {
  const d = (((a - b) % 8) + 8) % 8;
  return d > 4 ? 8 - d : d;
};
const octNear = function (ang) {
  return ((Math.round(ang / Q) % 8) + 8) % 8;
};
const BEND = [0, 0.3, 1.0, 5, 100];
const PORT_BEND = [0, 0.45, 1.5, 5, 12];
const B_IN45 = 0.32,
  B_IN90 = 1.05,
  K_FIT = 1.6,
  PORT_MISS = 6,
  STUB = 0.12;

function crossings(edges, gx, gy, eps) {
  const raw = [],
    cuts = edges.map(function () {
      return [];
    }),
    box = edges.map(function (e) {
      return [Math.min(gx[e.a], gx[e.b]), Math.min(gy[e.a], gy[e.b]), Math.max(gx[e.a], gx[e.b]), Math.max(gy[e.a], gy[e.b])];
    });
  const ori = function (ax, ay, bx, by, cx, cy) {
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  };
  for (let i = 0; i < edges.length; i++)
    for (let j = i + 1; j < edges.length; j++) {
      const p = edges[i],
        q = edges[j],
        bi = box[i],
        bj = box[j];
      if (bi[0] > bj[2] || bj[0] > bi[2] || bi[1] > bj[3] || bj[1] > bi[3]) continue;
      if (p.a === q.a || p.a === q.b || p.b === q.a || p.b === q.b) continue;
      const ax = gx[p.a],
        ay = gy[p.a],
        bx = gx[p.b],
        by = gy[p.b],
        cx = gx[q.a],
        cy = gy[q.a],
        dx = gx[q.b],
        dy = gy[q.b];
      const d1 = ori(ax, ay, bx, by, cx, cy),
        d2 = ori(ax, ay, bx, by, dx, dy),
        d3 = ori(cx, cy, dx, dy, ax, ay),
        d4 = ori(cx, cy, dx, dy, bx, by);
      if (!(d1 * d2 < 0 && d3 * d4 < 0)) continue;
      const t = d3 / (d3 - d4),
        u = d1 / (d1 - d2);
      if (t < 0.02 || t > 0.98 || u < 0.02 || u > 0.98) continue;
      raw.push({ i: i, j: j, t: t, u: u, x: ax + (bx - ax) * t, y: ay + (by - ay) * t });
    }
  const par = raw.map(function (_, k) {
      return k;
    }),
    find = function (k) {
      while (par[k] !== k) k = par[k] = par[par[k]];
      return k;
    };
  for (let p = 0; p < raw.length; p++)
    for (let q = p + 1; q < raw.length; q++)
      if (Math.hypot(raw[p].x - raw[q].x, raw[p].y - raw[q].y) < eps) par[find(p)] = find(q);
  const pts = [],
    idOf = new Map(),
    cnt = [];
  raw.forEach(function (r, k) {
    const root = find(k);
    let v = idOf.get(root);
    if (v == null) {
      v = pts.length;
      idOf.set(root, v);
      pts.push([0, 0]);
      cnt.push(0);
    }
    pts[v][0] += r.x;
    pts[v][1] += r.y;
    cnt[v]++;
    r.v = v;
  });
  pts.forEach(function (p, v) {
    p[0] /= cnt[v];
    p[1] /= cnt[v];
  });
  const add = function (ei, t, v) {
    const c = cuts[ei].find(function (o) {
      return o.v === v;
    });
    if (c) {
      c.t = (c.t * c.n + t) / (c.n + 1);
      c.n++;
    } else cuts[ei].push({ t: t, v: v, n: 1 });
  };
  for (const r of raw) {
    add(r.i, r.t, r.v);
    add(r.j, r.u, r.v);
  }
  return { pts: pts, cuts: cuts };
}

function scaleMap(edges, unit) {
  const lens = edges
    .map(function (e) {
      return e.geo;
    })
    .filter(function (v) {
      return v > 1e-6;
    })
    .sort(function (a, b) {
      return a - b;
    });
  const s = unit / Math.max(0.5, lens[lens.length >> 1] || 1);
  const map = function (x, y) {
    return [x * s, y * s];
  };
  map.W = 0;
  map.H = 0;
  map.unit = unit;
  map.scale = s;
  return map;
}

function simplify(px, py, ids, tol) {
  const n = ids.length,
    keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const r = stack.pop(),
      i0 = r[0],
      i1 = r[1];
    if (i1 - i0 < 2) continue;
    const ax = px[ids[i0]],
      ay = py[ids[i0]],
      dx = px[ids[i1]] - ax,
      dy = py[ids[i1]] - ay,
      L = Math.hypot(dx, dy);
    let best = -1,
      bd = tol;
    for (let k = i0 + 1; k < i1; k++) {
      const x = px[ids[k]] - ax,
        y = py[ids[k]] - ay,
        d = L > 1e-9 ? Math.abs(x * dy - y * dx) / L : Math.hypot(x, y);
      if (d > bd) {
        bd = d;
        best = k;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i0, best], [best, i1]);
    }
  }
  const out = [];
  for (let k = 0; k < n; k++) if (keep[k]) out.push(k);
  return out;
}

function assignPorts(ends) {
  const k = ends.length,
    TAU = 2 * Math.PI;
  if (k > 8)
    return ends.map(function (e) {
      return octNear(e.phi);
    });
  const order = ends
    .map(function (_, i) {
      return i;
    })
    .sort(function (a, b) {
      return (((ends[a].phi % TAU) + TAU) % TAU) - (((ends[b].phi % TAU) + TAU) % TAU) || a - b;
    });
  const asg = new Int8Array(k),
    port = new Int8Array(k),
    best = new Int8Array(k);
  let bc = Infinity;
  const score = function () {
    for (let j = 0; j < k; j++) port[order[j]] = asg[j];
    let c = 0;
    for (let i = 0; i < k; i++) {
      const d = angDiff(ends[i].phi, port[i] * Q);
      c += d * d * ends[i].w;
      const m = ends[i].mate;
      if (m > i) c += PORT_BEND[octDiff(port[i], (port[m] + 4) % 8)] * ends[i].mw;
    }
    if (c < bc - 1e-12) {
      bc = c;
      best.set(port);
    }
  };
  const rec = function (j, prev, o0) {
    if (j === k) {
      score();
      return;
    }
    for (let r = prev + 1; r <= 8 - (k - j); r++) {
      asg[j] = (o0 + r) % 8;
      rec(j + 1, r, o0);
    }
  };
  for (let o0 = 0; o0 < 8; o0++) {
    asg[0] = o0;
    rec(1, 0, o0);
  }
  return Array.from(best);
}

function solve(lay, net, unit) {
  const st = lay.st,
    N0 = st.length,
    out = new Map();
  if (!N0) return out;
  const gx0 = new Float64Array(N0),
    gy0 = new Float64Array(N0);
  for (let i = 0; i < N0; i++) {
    const s = net.stations[st[i]];
    gx0[i] = s.x;
    gy0[i] = s.y;
  }
  const geoLens = lay.edges
    .map(function (e) {
      return e.geo;
    })
    .sort(function (a, b) {
      return a - b;
    });
  const X = crossings(lay.edges, gx0, gy0, Math.max(0.5, geoLens[geoLens.length >> 1] || 1) * 0.12),
    NX = N0 + X.pts.length;
  const geoX = [],
    geoY = [];
  for (let i = 0; i < N0; i++) {
    geoX.push(gx0[i]);
    geoY.push(gy0[i]);
  }
  X.pts.forEach(function (p) {
    geoX.push(p[0]);
    geoY.push(p[1]);
  });
  const warp = scaleMap(lay.edges, unit);
  out.warp = warp;
  const qx = [],
    qy = [];
  for (let i = 0; i < NX; i++) {
    const q = warp(geoX[i], geoY[i]);
    qx.push(q[0]);
    qy.push(q[1]);
  }
  const dropX = new Uint8Array(X.pts.length);
  lay.edges.forEach(function (e, ei) {
    const L = Math.hypot(qx[e.a] - qx[e.b], qy[e.a] - qy[e.b]),
      cs = X.cuts[ei]
        .slice()
        .sort(function (p, q) {
          return p.t - q.t;
        });
    for (let k = 0; k < cs.length; k++)
      if ((k && (cs[k].t - cs[k - 1].t) * L < unit * 0.35) || (k + 1 < cs.length && (cs[k + 1].t - cs[k].t) * L < unit * 0.35)) dropX[cs[k].v] = 1;
  });
  X.cuts = X.cuts.map(function (cs, ei) {
    const e = lay.edges[ei],
      L = Math.hypot(qx[e.a] - qx[e.b], qy[e.a] - qy[e.b]),
      g = L > 1e-9 ? Math.min(0.4, (unit * 0.3) / L) : 0.4;
    return cs
      .filter(function (c) {
        return !dropX[c.v];
      })
      .map(function (c) {
        return { t: Math.min(1 - g, Math.max(g, c.t)), v: c.v, n: c.n };
      });
  });

  const keyOf = function (e) {
    return e.lines
      .map(function (l) {
        return l.lid;
      })
      .sort()
      .join(',');
  };
  const links = [],
    adj = [];
  for (let i = 0; i < NX; i++) adj.push([]);
  const eLen = [];
  lay.edges.forEach(function (e, ei) {
    const k = keyOf(e),
      cs = X.cuts[ei].slice().sort(function (p, q) {
        return p.t - q.t;
      });
    eLen.push(Math.hypot(qx[e.a] - qx[e.b], qy[e.a] - qy[e.b]));
    let prev = e.a,
      pt = 0;
    const push = function (to, t) {
      const id = links.length;
      links.push({ n0: prev, n1: to, t0: pt, t1: t, e: ei, key: k });
      adj[prev].push({ to: to, key: k, l: id });
      adj[to].push({ to: prev, key: k, l: id });
      prev = to;
      pt = t;
    };
    for (const c of cs) push(N0 + c.v, c.t);
    push(e.b, 1);
  });
  const LMIN = unit * 0.75;
  const lineMed = new Map();
  {
    const byLine = new Map();
    for (const e of lay.edges)
      for (const l of e.lines) {
        let a = byLine.get(l.lid);
        if (!a) byLine.set(l.lid, (a = []));
        a.push(e.geo);
      }
    const gmed = Math.max(1e-6, geoLens[geoLens.length >> 1] || 1);
    byLine.forEach(function (a, lid) {
      a.sort(function (p, q) {
        return p - q;
      });
      lineMed.set(lid, Math.min(1, Math.max(0.3, a[a.length >> 1] / gmed / 0.75)));
    });
  }
  const eMin = lay.edges.map(function (e) {
    let k = 0.3;
    for (const l of e.lines) k = Math.max(k, lineMed.get(l.lid) || 1);
    return LMIN * k;
  });
  const lt = eLen.map(function (L, ei) {
    return Math.max(L, eMin[ei]);
  });

  const isKey = new Uint8Array(NX);
  for (let i = 0; i < NX; i++) if (adj[i].length !== 2 || adj[i][0].key !== adj[i][1].key || i >= N0) isKey[i] = 1;
  const seen = new Uint8Array(NX);
  for (let i = 0; i < NX; i++) {
    if (seen[i]) continue;
    const comp = [],
      qu = [i];
    seen[i] = 1;
    while (qu.length) {
      const v = qu.pop();
      comp.push(v);
      for (const e of adj[v])
        if (!seen[e.to]) {
          seen[e.to] = 1;
          qu.push(e.to);
        }
    }
    if (
      comp.some(function (v) {
        return isKey[v];
      })
    )
      continue;
    const ext = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ].map(function (d) {
      let b = comp[0],
        bv = -Infinity;
      for (const v of comp) {
        const s = qx[v] * d[0] + qy[v] * d[1];
        if (s > bv + 1e-9) {
          bv = s;
          b = v;
        }
      }
      return b;
    });
    const picked = new Set(ext);
    if (picked.size < 3) {
      const ring = comp.slice().sort(function (a, b) {
        return a - b;
      });
      for (let k = 0; k < 4; k++) picked.add(ring[Math.floor((k * ring.length) / 4)]);
    }
    picked.forEach(function (v) {
      isKey[v] = 1;
    });
  }
  const chains = [],
    usedL = new Uint8Array(links.length);
  for (let i = 0; i < NX; i++) {
    if (!isKey[i]) continue;
    for (const e0 of adj[i]) {
      if (usedL[e0.l]) continue;
      const seq = [i],
        ls = [];
      let cur = e0.to,
        el = e0.l;
      for (;;) {
        usedL[el] = 1;
        seq.push(cur);
        ls.push(el);
        if (isKey[cur]) break;
        const nx = adj[cur][0].l === el ? adj[cur][1] : adj[cur][0];
        cur = nx.to;
        el = nx.l;
      }
      chains.push({ seq: seq, ls: ls, key: links[ls[0]].key });
    }
  }

  const mustBend = new Uint8Array(chains.length);
  {
    const groups = new Map();
    chains.forEach(function (c, ci) {
      const a = c.seq[0],
        b = c.seq[c.seq.length - 1];
      if (a === b) mustBend[ci] = 1;
      const k = a < b ? a + '|' + b : b + '|' + a;
      let l = groups.get(k);
      if (!l) groups.set(k, (l = []));
      l.push(ci);
    });
    groups.forEach(function (l) {
      if (l.length < 2) return;
      l.sort(function (a, b) {
        return chains[a].seq.length - chains[b].seq.length || a - b;
      });
      for (let k = 1; k < l.length; k++) mustBend[l[k]] = 1;
    });
  }
  const linkLen = function (li) {
    const L = links[li],
      f = Math.abs(L.t1 - L.t0);
    return { lt: lt[L.e] * f, lmin: Math.max(unit * 0.18 * (eMin[L.e] / LMIN), eMin[L.e] * f) };
  };
  const TOL = unit * 0.3;

  const plan = function (rx, ry) {
    const refPhi = function (seq) {
      let acc = 0;
      const lim = unit * 0.9;
      for (let k = 1; k < seq.length; k++) {
        const a = seq[k - 1],
          b = seq[k],
          d = Math.hypot(rx[b] - rx[a], ry[b] - ry[a]);
        if (acc + d >= lim || k === seq.length - 1) {
          const t = d > 1e-9 ? Math.min(1, (lim - acc) / d) : 1,
            x = rx[a] + (rx[b] - rx[a]) * t,
            y = ry[a] + (ry[b] - ry[a]) * t;
          return Math.atan2(y - ry[seq[0]], x - rx[seq[0]]);
        }
        acc += d;
      }
      return 0;
    };
    const endsAt = new Map();
    chains.forEach(function (c, ci) {
      for (const end of [0, 1]) {
        const v = end ? c.seq[c.seq.length - 1] : c.seq[0];
        let l = endsAt.get(v);
        if (!l) endsAt.set(v, (l = []));
        l.push({ c: ci, end: end });
      }
    });
    const port = chains.map(function () {
      return [0, 0];
    });
    endsAt.forEach(function (list, v) {
      const ends = list.map(function (o) {
        const c = chains[o.c],
          seq = o.end ? c.seq.slice().reverse() : c.seq;
        return { phi: refPhi(seq), w: 1, mate: -1, mw: 0, lines: c.key.split(',') };
      });
      const byLine = new Map();
      ends.forEach(function (e, i) {
        for (const l of e.lines) {
          let a = byLine.get(l);
          if (!a) byLine.set(l, (a = []));
          a.push(i);
        }
      });
      byLine.forEach(function (a) {
        if (a.length !== 2) return;
        const i = a[0],
          j = a[1];
        if (ends[i].mate < 0 && ends[j].mate < 0) {
          ends[i].mate = j;
          ends[j].mate = i;
          ends[i].mw = ends[j].mw = v >= N0 ? 4 : 1;
        }
      });
      const res = assignPorts(ends);
      list.forEach(function (o, i) {
        port[o.c][o.end] = res[i];
      });
    });

    const nodeX = rx.slice(0, NX),
      nodeY = ry.slice(0, NX),
      subs = [],
      runs = [],
      bends = [];
    for (let ci = 0; ci < chains.length; ci++) {
      const c = chains[ci],
        seq = c.seq,
        Pa = port[ci][0],
        Ab = (port[ci][1] + 4) % 8;
      const shp = simplify(rx, ry, seq, TOL);
      const P = shp.length - 1,
        opts = [];
      for (let j = 0; j < P; j++) {
        const i0 = shp[j],
          i1 = shp[j + 1],
          vx = rx[seq[i1]] - rx[seq[i0]],
          vy = ry[seq[i1]] - ry[seq[i0]],
          L = Math.hypot(vx, vy) || 1e-9,
          phi = Math.atan2(vy, vx),
          lu = Math.max(0.5, L / unit),
          o = [];
        for (let d = 0; d < 8; d++) {
          const dev = angDiff(phi, d * Q);
          if (dev <= 1.2) o.push({ e: d, x: d, c: K_FIT * lu * dev * dev, f: -1 });
        }
        for (let d1 = 0; d1 < 8; d1++)
          for (const s of [1, -1, 2, -2]) {
            const d2 = (d1 + s + 8) % 8,
              u1 = DIRS[d1],
              u2 = DIRS[d2],
              det = u1[0] * u2[1] - u1[1] * u2[0];
            const a = (vx * u2[1] - vy * u2[0]) / det,
              b = (u1[0] * vy - u1[1] * vx) / det;
            if (a < L * 0.12 || b < L * 0.12) continue;
            o.push({ e: d1, x: d2, c: Math.abs(s) === 1 ? B_IN45 : B_IN90, f: a / (a + b) });
          }
        opts.push(o);
      }
      const single = function (j) {
        return shp[j + 1] - shp[j] === 1;
      };
      const endCost = function (j, d, P0, op) {
        if (d === P0) return 0;
        return op.f >= 0 && single(j) ? PORT_MISS + BEND[octDiff(d, P0)] : STUB + BEND[octDiff(d, P0)];
      };
      let cost = null;
      const back = [];
      for (let j = 0; j < P; j++) {
        const nc = new Float64Array(16).fill(Infinity),
          nb = new Array(16);
        for (const op of opts[j]) {
          const inB = op.f >= 0 ? 1 : 0;
          const take = function (base, prevS, bent) {
            let tot = base + op.c,
              nbent = bent | inB;
            if (j === P - 1) {
              tot += endCost(j, op.x, Ab, op);
              if (op.x !== Ab) nbent = 1;
            }
            const ns = op.x * 2 + nbent;
            if (tot < nc[ns]) {
              nc[ns] = tot;
              nb[ns] = { op: op, prev: prevS };
            }
          };
          if (j === 0) take(endCost(0, op.e, Pa, op), -1, op.e !== Pa ? 1 : 0);
          else
            for (let s = 0; s < 16; s++) {
              if (cost[s] === Infinity) continue;
              const x = s >> 1;
              take(cost[s] + BEND[octDiff(x, op.e)], s, (s & 1) | (x !== op.e ? 1 : 0));
            }
        }
        back.push(nb);
        cost = nc;
      }
      let bs = -1;
      for (let s = 0; s < 16; s++) if ((!mustBend[ci] || s & 1) && cost[s] < Infinity && (bs < 0 || cost[s] < cost[bs])) bs = s;
      if (bs < 0) for (let s = 0; s < 16; s++) if (cost[s] < Infinity && (bs < 0 || cost[s] < cost[bs])) bs = s;
      const choice = new Array(P);
      for (let j = P - 1; j >= 0; j--) {
        const b = back[j][bs];
        choice[j] = b.op;
        bs = b.prev;
      }
      const stubA = choice[0].e !== Pa && !(choice[0].f >= 0 && single(0)) ? Pa : -1;
      const stubB = choice[P - 1].x !== Ab && !(choice[P - 1].f >= 0 && single(P - 1)) ? Ab : -1;
      let run = null;
      const addSub = function (a, b, d, lmin, ltv) {
        if (!run || run.d !== d || run.nodes[run.nodes.length - 1] !== a) {
          run = { d: d, subs: [], nodes: [a] };
          runs.push(run);
        }
        const s = { a: a, b: b, d: d, lmin: lmin, lt: ltv };
        subs.push(s);
        run.subs.push(s);
        run.nodes.push(b);
      };
      const m = seq.length - 1,
        pl = new Array(m);
      for (let j = 0; j < P; j++) {
        const i0 = shp[j],
          i1 = shp[j + 1],
          op = choice[j];
        if (op.f < 0) {
          for (let k = i0; k < i1; k++) pl[k] = [{ d: op.e, f: 1 }];
          continue;
        }
        if (i1 - i0 >= 2) {
          const acc = [0];
          for (let k = i0 + 1; k <= i1; k++)
            acc.push(acc[acc.length - 1] + Math.hypot(rx[seq[k]] - rx[seq[k - 1]], ry[seq[k]] - ry[seq[k - 1]]));
          const S = acc[acc.length - 1] || 1;
          let kb = i0 + 1,
            bd = Infinity;
          for (let k = i0 + 1; k < i1; k++) {
            const d = Math.abs(acc[k - i0] / S - op.f);
            if (d < bd) {
              bd = d;
              kb = k;
            }
          }
          if (bd > 0.15) {
            let kc = i0;
            while (kc < i1 - 1 && acc[kc + 1 - i0] / S < op.f) kc++;
            const a0 = acc[kc - i0] / S,
              a1 = acc[kc + 1 - i0] / S,
              fr = a1 > a0 ? Math.min(0.85, Math.max(0.15, (op.f - a0) / (a1 - a0))) : 0.5;
            for (let k = i0; k < i1; k++)
              pl[k] = k < kc ? [{ d: op.e, f: 1 }] : k > kc ? [{ d: op.x, f: 1 }] : [{ d: op.e, f: fr }, { d: op.x, f: 1 - fr }];
            continue;
          }
          for (let k = i0; k < i1; k++) pl[k] = [{ d: k < kb ? op.e : op.x, f: 1 }];
          continue;
        }
        pl[i0] = [{ d: op.e, f: op.f }, { d: op.x, f: 1 - op.f }];
      }
      const stubF = function (k) {
        return Math.min(0.4, (unit * 0.3) / Math.max(linkLen(c.ls[k]).lt, 1e-9));
      };
      if (stubA >= 0) {
        const fs = stubF(0);
        pl[0] = [{ d: stubA, f: fs, stub: 1 }].concat(
          pl[0].map(function (p) {
            return { d: p.d, f: p.f * (1 - fs) };
          }),
        );
      }
      if (stubB >= 0) {
        const fs = stubF(m - 1);
        pl[m - 1] = pl[m - 1]
          .map(function (p) {
            return { d: p.d, f: p.f * (1 - fs), stub: p.stub };
          })
          .concat([{ d: stubB, f: fs, stub: 1 }]);
      }
      for (let k = 0; k < m; k++) {
        const li = c.ls[k],
          L = links[li],
          fwd = L.n0 === seq[k],
          ll = linkLen(li),
          parts = pl[k],
          ta = fwd ? L.t0 : L.t1,
          tb = fwd ? L.t1 : L.t0;
        let prevNode = seq[k],
          acc = 0;
        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          let nxt = seq[k + 1];
          if (p < parts.length - 1) {
            acc += part.f;
            nxt = nodeX.length;
            nodeX.push(rx[seq[k]] + (rx[seq[k + 1]] - rx[seq[k]]) * acc);
            nodeY.push(ry[seq[k]] + (ry[seq[k + 1]] - ry[seq[k]]) * acc);
            bends.push({ v: nxt, e: L.e, t: ta + (tb - ta) * acc });
          }
          if (part.stub) addSub(prevNode, nxt, part.d, unit * 0.22, unit * 0.3);
          else addSub(prevNode, nxt, part.d, Math.max(unit * 0.12, ll.lmin * part.f), ll.lt * part.f);
          prevNode = nxt;
        }
      }
    }
    return { subs: subs, runs: runs, bends: bends, px: Float64Array.from(nodeX), py: Float64Array.from(nodeY) };
  };

  const relax = function (L, rounds) {
    const subs = L.subs,
      px = L.px,
      py = L.py,
      NN = px.length,
      rx = Float64Array.from(px),
      ry = Float64Array.from(py);
    const project = function (w, kLen) {
      for (let pass = 0; pass < 2; pass++) {
        for (let s0 = 0; s0 < subs.length; s0++) {
          const e = subs[pass ? subs.length - 1 - s0 : s0],
            u = DIRS[e.d],
            vx = px[e.b] - px[e.a],
            vy = py[e.b] - py[e.a];
          let l = vx * u[0] + vy * u[1];
          if (l < e.lmin) l = e.lmin;
          else {
            l += (e.lt - l) * kLen;
            if (l > e.lt * 2.2) l -= (l - e.lt * 2.2) * 0.5;
          }
          const cx = (u[0] * l - vx) * 0.5 * w,
            cy = (u[1] * l - vy) * 0.5 * w;
          px[e.a] -= cx;
          py[e.a] -= cy;
          px[e.b] += cx;
          py[e.b] += cy;
        }
      }
    };
    const anchor = function (k) {
      for (let i = 0; i < NX; i++) {
        px[i] += (qx[i] - px[i]) * k;
        py[i] += (qy[i] - py[i]) * k;
      }
    };
    const CLEAR = unit * 0.55,
      cell = unit * 1.2;
    const separate = function (w) {
      const OFF = 5000,
        KW = 20000,
        grid = new Map(),
        put = function (x, y, v) {
          const key = (Math.floor(x / cell) + OFF) * KW + Math.floor(y / cell) + OFF;
          let l = grid.get(key);
          if (!l) grid.set(key, (l = []));
          l.push(v);
        };
      const len = subs.map(function (e) {
        return Math.hypot(px[e.b] - px[e.a], py[e.b] - py[e.a]);
      });
      subs.forEach(function (e, i) {
        const n = Math.max(1, Math.round(len[i] / (unit * 0.4)));
        for (let k = 0; k <= n; k++) put(px[e.a] + ((px[e.b] - px[e.a]) * k) / n, py[e.a] + ((py[e.b] - py[e.a]) * k) / n, { e: i, t: k / n });
      });
      const mv = new Float64Array(NN * 2),
        cnt = new Float64Array(NN);
      const fromNode = function (e, i, t, v) {
        return (v === e.a ? t : 1 - t) * len[i];
      };
      const add = function (v, x, y) {
        mv[2 * v] += x;
        mv[2 * v + 1] += y;
        cnt[v]++;
      };
      grid.forEach(function (list, key) {
        const cxx = Math.floor(key / KW),
          cyy = key - cxx * KW;
        for (const sp of list) {
          const ea = subs[sp.e],
            sx = px[ea.a] + (px[ea.b] - px[ea.a]) * sp.t,
            sy = py[ea.a] + (py[ea.b] - py[ea.a]) * sp.t;
          for (let gx0 = cxx - 1; gx0 <= cxx + 1; gx0++)
            for (let gy0 = cyy - 1; gy0 <= cyy + 1; gy0++) {
              for (const other of grid.get(gx0 * KW + gy0) || []) {
                if (other.e <= sp.e) continue;
                const eb = subs[other.e];
                let near = false;
                for (const v of [ea.a, ea.b])
                  if ((v === eb.a || v === eb.b) && (fromNode(ea, sp.e, sp.t, v) < unit * 0.9 || fromNode(eb, other.e, other.t, v) < unit * 0.9)) near = true;
                if (near) continue;
                const qx2 = px[eb.a] + (px[eb.b] - px[eb.a]) * other.t,
                  qy2 = py[eb.a] + (py[eb.b] - py[eb.a]) * other.t;
                let dx = sx - qx2,
                  dy = sy - qy2,
                  dd = Math.hypot(dx, dy);
                if (dd >= CLEAR) continue;
                const gx = rx[ea.a] + (rx[ea.b] - rx[ea.a]) * sp.t - (rx[eb.a] + (rx[eb.b] - rx[eb.a]) * other.t),
                  gy = ry[ea.a] + (ry[ea.b] - ry[ea.a]) * sp.t - (ry[eb.a] + (ry[eb.b] - ry[eb.a]) * other.t),
                  gl = Math.hypot(gx, gy);
                if (gl > 1e-6 && dx * gx + dy * gy < 0) {
                  const f = ((CLEAR + dd) / gl) * 0.5 * w;
                  dx = gx * f;
                  dy = gy * f;
                } else {
                  if (dd < 1e-3) {
                    dx = 1;
                    dy = 0.3;
                    dd = 1.04;
                  }
                  const f = ((CLEAR - dd) / dd) * 0.5 * w;
                  dx *= f;
                  dy *= f;
                }
                add(ea.a, dx * (1 - sp.t), dy * (1 - sp.t));
                add(ea.b, dx * sp.t, dy * sp.t);
                add(eb.a, -dx * (1 - other.t), -dy * (1 - other.t));
                add(eb.b, -dx * other.t, -dy * other.t);
              }
            }
        }
      });
      for (let v = 0; v < NN; v++)
        if (cnt[v]) {
          px[v] += mv[2 * v] / cnt[v];
          py[v] += mv[2 * v + 1] / cnt[v];
        }
    };
    for (let it = 0; it < rounds; it++) {
      project(0.9, 0.04);
      anchor(0.01);
      if (it % 5 === 4) separate(0.6);
    }
    for (let it = 0; it < 120; it++) {
      project(0.9, 0.04);
      if (it % 6 === 5) separate(0.5);
    }
    for (let it = 0; it < 200; it++) project(1, 0.02);
  };
  const runFit = function (L, r) {
    const a = r.nodes[0],
      b = r.nodes[r.nodes.length - 1],
      d = DIRS[r.d],
      vx = L.px[b] - L.px[a],
      vy = L.py[b] - L.py[a];
    return { perp: Math.abs(vx * d[1] - vy * d[0]), along: vx * d[0] + vy * d[1] };
  };
  const misfit = function (L, r) {
    const f = runFit(L, r),
      lmin = r.subs.reduce(function (t, e) {
        return t + e.lmin;
      }, 0);
    return f.perp > unit * 0.2 || f.along < lmin * 0.7;
  };

  let lay2 = plan(qx, qy);
  relax(lay2, 300);
  const nMis = lay2.runs.filter(function (r) {
    return misfit(lay2, r);
  }).length;
  if (nMis) {
    const rx = Array.from(lay2.px.subarray(0, NX)),
      ry = Array.from(lay2.py.subarray(0, NX)),
      L2 = plan(rx, ry);
    relax(L2, 160);
    if (
      L2.runs.filter(function (r) {
        return misfit(L2, r);
      }).length < nMis
    )
      lay2 = L2;
  }
  const subs = lay2.subs,
    runs = lay2.runs,
    bends = lay2.bends,
    px = lay2.px,
    py = lay2.py,
    NN = px.length;
  {
    const skip = new Set(
        runs.filter(function (r) {
          return misfit(lay2, r);
        }),
      ),
      px0 = Float64Array.from(px),
      py0 = Float64Array.from(py),
      tx = new Float64Array(NN),
      ty = new Float64Array(NN);
    const lminOf = function (r) {
      return r.subs.reduce(function (t, e) {
        return t + e.lmin;
      }, 0);
    };
    for (let round = 0; round < 4; round++) {
      const use = runs.filter(function (r) {
          return !skip.has(r);
        }),
        S = use.length,
        nrm = use.map(function (r) {
          const d = DIRS[r.d];
          return [-d[1], d[0]];
        });
      const ra = use.map(function (r) {
          return r.nodes[0];
        }),
        rb = use.map(function (r) {
          return r.nodes[r.nodes.length - 1];
        });
      const Np = function (x, y, o) {
        for (let s = 0; s < S; s++) o[s] = nrm[s][0] * (x[rb[s]] - x[ra[s]]) + nrm[s][1] * (y[rb[s]] - y[ra[s]]);
      };
      const NtL = function (l) {
        tx.fill(0);
        ty.fill(0);
        for (let s = 0; s < S; s++) {
          tx[ra[s]] -= l[s] * nrm[s][0];
          ty[ra[s]] -= l[s] * nrm[s][1];
          tx[rb[s]] += l[s] * nrm[s][0];
          ty[rb[s]] += l[s] * nrm[s][1];
        }
      };
      const b = new Float64Array(S),
        lam = new Float64Array(S),
        r = new Float64Array(S),
        p = new Float64Array(S),
        Ap = new Float64Array(S);
      px.set(px0);
      py.set(py0);
      Np(px, py, b);
      r.set(b);
      p.set(b);
      let rr = 0;
      for (let s = 0; s < S; s++) rr += r[s] * r[s];
      for (let it = 0; it < 400 && rr > 1e-8 * S; it++) {
        NtL(p);
        Np(tx, ty, Ap);
        let pAp = 0;
        for (let s = 0; s < S; s++) pAp += p[s] * Ap[s];
        if (!(pAp > 1e-30)) break;
        const al = rr / pAp;
        let rn = 0;
        for (let s = 0; s < S; s++) {
          lam[s] += al * p[s];
          r[s] -= al * Ap[s];
          rn += r[s] * r[s];
        }
        const be = rn / rr;
        rr = rn;
        for (let s = 0; s < S; s++) p[s] = r[s] + be * p[s];
      }
      NtL(lam);
      for (let v = 0; v < NN; v++) {
        px[v] -= tx[v];
        py[v] -= ty[v];
      }
      const crushed = use.filter(function (r0) {
        return runFit(lay2, r0).along < lminOf(r0) * 0.5;
      });
      if (!crushed.length || round === 3) break;
      crushed.forEach(function (r0) {
        skip.add(r0);
      });
    }
    for (const r0 of runs) {
      if (r0.subs.length < 2) continue;
      const a = r0.nodes[0],
        c = r0.nodes[r0.nodes.length - 1],
        tot =
          r0.subs.reduce(function (s, e) {
            return s + e.lt;
          }, 0) || 1;
      let acc = 0;
      for (let k = 0; k < r0.subs.length - 1; k++) {
        acc += r0.subs[k].lt;
        const v = r0.nodes[k + 1],
          t = acc / tot;
        px[v] = px[a] + (px[c] - px[a]) * t;
        py[v] = py[a] + (py[c] - py[a]) * t;
      }
    }
  }
  if (N0 >= 3) {
    let ax = 0,
      ay = 0,
      bx = 0,
      by = 0;
    for (let i = 0; i < N0; i++) {
      ax += qx[i];
      ay += qy[i];
      bx += px[i];
      by += py[i];
    }
    ax /= N0;
    ay /= N0;
    bx /= N0;
    by /= N0;
    let num = 0,
      den = 0;
    for (let i = 0; i < N0; i++) {
      const ux = px[i] - bx,
        uy = py[i] - by;
      num += ux * (qx[i] - ax) + uy * (qy[i] - ay);
      den += ux * ux + uy * uy;
    }
    const k = den > 1e-9 && num > 0 ? Math.min(2, Math.max(0.5, num / den)) : 1;
    for (let v = 0; v < NN; v++) {
      px[v] = ax + (px[v] - bx) * k;
      py[v] = ay + (py[v] - by) * k;
    }
    out.fit = k;
  }
  for (let i = 0; i < N0; i++) out.set(st[i], [px[i], py[i]]);
  const inner = lay.edges.map(function () {
    return [];
  });
  lay.edges.forEach(function (e, ei) {
    for (const c of X.cuts[ei]) inner[ei].push({ t: c.t, v: N0 + c.v });
  });
  for (const b of bends) inner[b.e].push({ t: b.t, v: b.v });
  out.via = new Map();
  out.virt = [];
  lay.edges.forEach(function (e, ei) {
    if (!inner[ei].length) return;
    inner[ei].sort(function (p, q) {
      return p.t - q.t;
    });
    out.via.set(
      st[e.a] + '|' + st[e.b],
      inner[ei].map(function (o) {
        return [px[o.v], py[o.v]];
      }),
    );
  });
  for (let i = N0; i < NX; i++)
    if (!dropX[i - N0])
      out.virt.push({
        g: [geoX[i], geoY[i]],
        p: [px[i], py[i]],
      });
  for (const b of bends) {
    const e = lay.edges[b.e];
    out.virt.push({
      g: [gx0[e.a] + (gx0[e.b] - gx0[e.a]) * b.t, gy0[e.a] + (gy0[e.b] - gy0[e.a]) * b.t],
      p: [px[b.v], py[b.v]],
    });
  }
  return out;
}

export interface SchematicLayoutEdge {
  a: number;
  b: number;
  lines: { lid: string }[];
  geo: number;
}
export interface SchematicLayout {
  st: string[];
  edges: SchematicLayoutEdge[];
  xEdges: unknown[];
  nb: number[][];
  L: number;
}
export interface SchematicNet {
  stations: Record<string, { x: number; y: number }>;
}
export type SchematicSolveResult = Map<string, [number, number]> & {
  via?: Map<string, [number, number][]>;
  virt?: unknown[];
  fit?: number;
  warp?: unknown;
};

export function solveSchematic(lay: SchematicLayout, net: SchematicNet, unit: number): SchematicSolveResult {
  return solve(lay, net, unit) as SchematicSolveResult;
}
