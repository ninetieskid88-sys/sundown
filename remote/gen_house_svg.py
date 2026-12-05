"""Generates remote/public/js/house_svg.js (the isometric house on the remote Now tab). Run: python remote/gen_house_svg.py"""
import os
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'public', 'js', 'house_svg.js')
import math
C, S = math.cos(math.radians(30)), 0.5
K = 13.0
def P(x, y, z):  # world -> screen (before translate)
    return ((x - y) * C * K, (x + y) * S * K - z * K)
els = []
pts_all = []
def poly(pts, fill, extra=''):
    sc = [P(*p) for p in pts]; pts_all.extend(sc)
    els.append((f'<polygon points="{" ".join(f"{a:.1f},{b:.1f}" for a,b in sc)}" fill="{fill}"{extra}></polygon>'))
def line(a, b, stroke, w, extra=''):
    (x1,y1),(x2,y2) = P(*a), P(*b); pts_all.extend([(x1,y1),(x2,y2)])
    els.append(f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{stroke}" stroke-width="{w}"{extra}></line>')
def path(ps, stroke, w, cls='', extra=''):
    sc = [P(*p) for p in ps]; pts_all.extend(sc)
    d = 'M' + ' L'.join(f'{a:.1f} {b:.1f}' for a,b in sc)
    els.append(f'<path{(" class=%s" % chr(34)+cls+chr(34)) if cls else ""} d="{d}" fill="none" stroke="{stroke}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"{extra}></path>')
def quad_on_plane_x(x, y0, y1, z0, z1, fill, extra=''):  # rect on plane x=const
    poly([(x,y0,z0),(x,y1,z0),(x,y1,z1),(x,y0,z1)], fill, extra)
def quad_on_plane_y(y, x0, x1, z0, z1, fill, extra=''):
    poly([(x0,y,z0),(x1,y,z0),(x1,y,z1),(x0,y,z1)], fill, extra)

W, D, H = 7.0, 5.0, 3.0      # house footprint and front wall height
RB, RF = 4.3, 3.0            # roof height at back (y=0) and front (y=D)
roofz = lambda y: RB + (RF - RB) * (y / D)

# ground slab (rounded look via two layers)
poly([(-2.2,-1.6,0),(12.6,-1.6,0),(12.6,7.0,0),(-2.2,7.0,0)], '#EEF1F5')
poly([(-2.2,7.0,0),(12.6,7.0,0),(12.6,7.0,-0.35),(-2.2,7.0,-0.35)], '#E2E6EC')
poly([(12.6,-1.6,0),(12.6,7.0,0),(12.6,7.0,-0.35),(12.6,-1.6,-0.35)], '#D6DBE3')
# soft shadow of the house
poly([(0.4,0.4,0),(W+1.4,0.4,0),(W+1.4,D+0.9,0),(0.4,D+0.9,0)], '#111827', ' opacity=".06"')
# path / driveway strip
poly([(4.4,D,0.01),(5.8,D,0.01),(5.8,7.0,0.01),(4.4,7.0,0.01)], '#E3E7ED')

# walls
poly([(0,D,0),(W,D,0),(W,D,RF),(0,D,RF)], '#FFFFFF')                       # front-left face (y=D)
poly([(W,0,0),(W,D,0),(W,D,RF),(W,0,RB)], '#E3E8EF')                       # right face (x=W)
# timber cladding accent on front face
quad_on_plane_y(D, 0, 1.6, 0, RF, '#C8A27A')
for i in range(1,6):
    line((i*0.27,D,0.05),(i*0.27,D,RF-0.05), '#B48E66', 0.8)
# big glazing (lit, evening) on front
quad_on_plane_y(D, 2.1, 4.1, 0.7, 2.6, '#FFE7A8', ' class="lit"')
line((3.1,D,0.7),(3.1,D,2.6), '#E9C873', 1)
quad_on_plane_y(D, 2.1, 4.1, 0.7, 0.78, '#9AA3B0')
# door
quad_on_plane_y(D, 4.7, 5.5, 0, 2.3, '#3A414D')
# window strip on the right face
quad_on_plane_x(W, 1.0, 3.6, 1.5, 2.5, '#FFE7A8', ' class="lit"')
line((W,2.3,1.5),(W,2.3,2.5), '#E9C873', 1)

# roof slab: overhang + thickness, then panels
o = 0.35
r = [(-o,-o,roofz(-o)+0.05),(W+o,-o,roofz(-o)+0.05),(W+o,D+o,roofz(D+o)+0.05),(-o,D+o,roofz(D+o)+0.05)]
poly([(x,y,z-0.22) for x,y,z in [r[3],r[2]]] + [r[2],r[3]], '#1F2530')            # front edge thickness
poly([(x,y,z-0.22) for x,y,z in [r[2],r[1]]] + [r[1],r[2]], '#2A313D')            # right edge thickness
poly([r[0],r[1],r[2],r[3]], '#374151')                                            # roof top
# panels: 2 rows x 4
px0, px1, py0, py1 = 0.35, W-0.35, 0.35, D-0.35
cols, rows = 4, 2
gw, gh = 0.12, 0.14
pw = (px1-px0 - gw*(cols-1)) / cols
ph = (py1-py0 - gh*(rows-1)) / rows
for i in range(cols):
    for j in range(rows):
        x0 = px0 + i*(pw+gw); y0 = py0 + j*(ph+gh)
        x1, y1 = x0+pw, y0+ph
        z = lambda y: roofz(y)+0.09
        poly([(x0,y0,z(y0)),(x1,y0,z(y0)),(x1,y1,z(y1)),(x0,y1,z(y1))], '#1E3A66', ' class="pnl"')
        for k in (1,2):  # cell lines
            xx = x0 + pw*k/3
            line((xx,y0,z(y0)),(xx,y1,z(y1)), '#3B5F96', 0.6)
        yy = y0 + ph/2
        line((x0,yy,z(yy)),(x1,yy,z(yy)), '#3B5F96', 0.6)
        # sheen
        poly([(x0,y0,z(y0)),(x0+pw*0.45,y0,z(y0)),(x0+pw*0.2,y1,z(y1)),(x0,y1,z(y1))], '#FFFFFF', ' opacity=".07"')

# battery cabinet (free standing, right of the house, near the front)
bx0, bx1, by0, by1, bh = 7.8, 8.6, 2.8, 4.6, 2.6
poly([(bx0,by1,0),(bx1,by1,0),(bx1,by1,bh),(bx0,by1,bh)], '#FFFFFF')      # front face
poly([(bx1,by0,0),(bx1,by1,0),(bx1,by1,bh),(bx1,by0,bh)], '#DDE2EA')      # side
poly([(bx0,by0,bh),(bx1,by0,bh),(bx1,by1,bh),(bx0,by1,bh)], '#F3F5F8')    # top
# SoC strip on the front face: 70 %
quad_on_plane_y(by1, bx0+0.26, bx0+0.44, 0.35, 1.95, '#E5E7EB')
quad_on_plane_y(by1, bx0+0.26, bx0+0.44, 0.35, 0.35+1.6*0.70, '#10B981', ' id="soc-fill"')
STRIP = [P(bx0+0.26,by1,0.35), P(bx0+0.44,by1,0.35), P(bx0+0.44,by1,1.95), P(bx0+0.26,by1,1.95)]
# conduit battery -> house along the ground in front, animated
cond = [(bx0+0.35,by1,0.02),(bx0+0.35,5.55,0.02),(6.3,5.55,0.02),(6.3,D,0.02),(6.3,D,0.5)]
path(cond, '#DCE1E8', 4.5)
path(cond, '#111827', 4.5, 'fl', ' id="f-bat"')

# utility pole (back right)
gx, gy = 11.4, 0.2
line((gx,gy,0),(gx,gy,6.6), '#6B7280', 3.2, ' stroke-linecap="round"')
line((gx-0.9,gy+0.9,6.0),(gx+0.9,gy-0.9,6.0), '#6B7280', 2.6, ' stroke-linecap="round"')
line((gx-0.7,gy+0.7,6.0),(gx-0.7,gy+0.7,6.3), '#9CA3AF', 2.2)
line((gx+0.7,gy-0.7,6.0),(gx+0.7,gy-0.7,6.3), '#9CA3AF', 2.2)
# service wire: pole -> house roof corner (sagging), animated
a = (gx-0.7,gy+0.7,5.95); b = (W, 0.5, RB-0.75)
mid = ((a[0]+b[0])/2, (a[1]+b[1])/2, (a[2]+b[2])/2 - 0.55)
def qbez(p0,p1,p2,n=14):
    return [tuple((1-t)**2*p0[i] + 2*(1-t)*t*p1[i] + t*t*p2[i] for i in range(3)) for t in [k/n for k in range(n+1)]]
wire = qbez(b, mid, a)
path(wire, '#CBD2DC', 2.2)
path(wire, '#257de0', 3.4, 'fl', ' id="f-grid"')

# panels -> house (solar trickle): short animated drop on the roof edge is noisy; use a glow pulse on panels instead


xs = [p[0] for p in pts_all]; ys = [p[1] for p in pts_all]
minx, miny, maxx, maxy = min(xs), min(ys), max(xs), max(ys)
pad = 6
w, h = maxx-minx+2*pad, maxy-miny+2*pad
dx, dy = pad-minx, pad-miny
svg = f'<g transform="translate({dx:.1f} {dy:.1f})">' + ''.join(els) + '</g>'
strip = [[round(a,1), round(b,1)] for a,b in STRIP]  # inside the translated group
V = lambda p: [round(p[0]+dx,1), round(p[1]+dy,1)]
anch = {'home': V(P(0.8, D, 2.0)), 'solar': V(P(5.2, 1.4, roofz(1.4)+0.1)),
        'bat': V(P(bx0+0.4, by1, 0.02)), 'grid': V(P(gx, gy, 0))}
import json
js = f"""// Generated isometric house (mockup geometry). Dynamic parts: #f-bat (battery cable, path runs battery -> house),
// #f-grid (service wire, path runs house -> pole), #soc-fill (battery level strip), .lit windows, .pnl panels.
export const VIEW = [{w:.0f}, {h:.0f}];
export const STRIP = {json.dumps(strip)};  // level strip corners (group coords): bottom-left, bottom-right, top-right, top-left
export const ANCH = {json.dumps(anch)};  // leader-line targets for the figures (view coords)
export const SVG = `{svg}`;
"""
open(OUT, 'w', encoding='utf-8').write(js)
print(w, h, strip)
