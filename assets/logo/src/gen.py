import math, pathlib
_OUT = pathlib.Path(__file__).parent.parent
CX,CY,R=395,500,178
def eyes(cx,cy,r,w=0.21,l=0.52,fill='#FFFFFF',extra=''):
    out=[]
    for ex,ey in ((0.13,-0.24),(0.59,-0.415)):
        x=cx+ex*r; y=cy+ey*r; W=w*r; L=l*r
        out.append(f'<rect x="{x-W/2:.2f}" y="{y-L/2:.2f}" width="{W:.2f}" height="{L:.2f}" rx="{W/2:.2f}" transform="rotate(-34 {x:.2f} {y:.2f})" fill="{fill}"{extra}/>')
    return '\n    '.join(out)
def arc(r,a0,a1):
    # angles in degrees, 0 = +x, clockwise (svg y down)
    p=lambda a:(CX+r*math.cos(math.radians(a)),CY+r*math.sin(math.radians(a)))
    x0,y0=p(a0);x1,y1=p(a1); large=1 if (a1-a0)%360>180 else 0
    return f'M{x0:.2f} {y0:.2f} A{r} {r} 0 {large} 1 {x1:.2f} {y1:.2f}'
RR=212
BLUE='#1F6BFF'; NAVY='#0E1838'
ring=[f'<path d="{arc(RR,108,252)}" stroke="{BLUE}" stroke-width="5" fill="none" stroke-linecap="round"/>']
# right-side dashed segments (top and bottom), ticks at boundaries
for a0,a1 in ((257,278),(284,296),(302,318),(42,58),(64,76),(82,103)):
    ring.append(f'<path d="{arc(RR,a0,a1)}" stroke="{BLUE}" stroke-width="3" fill="none" stroke-linecap="round"/>')
def tick(a,l=14):
    c,s=math.cos(math.radians(a)),math.sin(math.radians(a))
    return f'<line x1="{CX+(RR-l/2)*c:.2f}" y1="{CY+(RR-l/2)*s:.2f}" x2="{CX+(RR+l/2)*c:.2f}" y2="{CY+(RR+l/2)*s:.2f}" stroke="{BLUE}" stroke-width="3" stroke-linecap="round"/>'
for a in (254.5,281,99.5,79): ring.append(tick(a))
ringsvg='\n    '.join(ring)
# lines + nodes
x0=CX+R-4
lines=f'''<path d="M{x0} 478 H600 L725 354 H790" />
    <path d="M{x0} 500 H820" />
    <path d="M{x0} 522 H600 L725 646 H790" />'''
nodes=''.join(f'<rect x="{x-18}" y="{y-18}" width="36" height="36" rx="6" fill="{BLUE}"/>' for x,y in ((812,354),(842,500),(812,646)))
defs=f'''<defs>
    <radialGradient id="orb" cx="0.62" cy="0.28" r="0.85">
      <stop offset="0" stop-color="#25306B"/>
      <stop offset="0.55" stop-color="#141D45"/>
      <stop offset="1" stop-color="#0A1128"/>
    </radialGradient>
    <filter id="glow" x="-80%" y="-80%" width="260%" height="260%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="7" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>'''
logo_body=f'''{defs}
  <g id="ring">
    {ringsvg}
  </g>
  <g id="links" stroke="{NAVY}" stroke-width="5" fill="none" stroke-linejoin="round" stroke-linecap="round">
    {lines}
  </g>
  <g id="nodes">{nodes}</g>
  <circle id="orb" cx="{CX}" cy="{CY}" r="{R}" fill="url(#orb)"/>
  <g id="eyes" filter="url(#glow)">
    {eyes(CX,CY,R,fill='#F4F7FF')}
  </g>'''
VB="160 140 720 720"
open(_OUT/'logo.svg','w').write(f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="{VB}" width="720" height="720">
  <title>grokbot-dispatcher</title>
  {logo_body}
</svg>
''')
# mark: flat, eyes slightly bolder for small sizes
open(_OUT/'mark.svg','w').write(f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <title>grokbot-dispatcher mark</title>
  <circle cx="32" cy="32" r="31" fill="#141D45"/>
  {eyes(32,32,31,w=0.23,l=0.54)}
</svg>
''')
open(_OUT/'mark-small.svg','w').write(f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <title>grokbot-dispatcher mark (16-24 px)</title>
  <circle cx="32" cy="32" r="31.5" fill="#141D45"/>
  {eyes(32,32,31.5,w=0.27,l=0.58)}
</svg>
''')
open(_OUT/'mark-template.svg','w').write(f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs><mask id="m"><rect width="64" height="64" fill="#fff"/>
  {eyes(32,32,30,w=0.27,l=0.58,fill='#000')}
  </mask></defs>
  <circle cx="32" cy="32" r="30" fill="#000" mask="url(#m)"/>
</svg>
''')
# wordmark: logo scaled into left, text right
open(_OUT/'logo-wordmark.svg','w').write(f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 300" width="1200" height="300">
  <title>grokbot-dispatcher</title>
  <svg x="10" y="20" width="390" height="260" viewBox="175 270 690 460">
  {logo_body}
  </svg>
  <text x="430" y="158" font-family="Inter, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="76" font-weight="700" letter-spacing="-1.5" fill="{NAVY}">grokbot-<tspan fill="{BLUE}">dispatcher</tspan></text>
  <text x="433" y="210" font-family="Inter, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="30" font-weight="400" fill="#5A6482">Dispatch coding agents from your Grok Bot</text>
</svg>
''')

# dark-background wordmark variant
d=open(_OUT/'logo-wordmark.svg').read().replace('fill="#0E1838">grokbot-','fill="#EEF2FF">grokbot-').replace('fill="#5A6482"','fill="#A9B3CF"').replace('stroke="#0E1838"','stroke="#8FA3D9"')
open(_OUT/'logo-wordmark-dark.svg','w').write(d)
