from PIL import Image
import numpy as np, subprocess, re, pathlib
_OUT = pathlib.Path(__file__).parent.parent
def orb_only(src,s,out):
    svg=open(src).read(); svg=re.sub(r'<rect[^>]*rotate[^>]*/>','',svg)
    svg=re.sub(r'<defs>.*</defs>','',svg,flags=re.S).replace(' mask="url(#m)"','')
    open('/tmp/o.svg','w').write(svg)
    subprocess.run(['rsvg-convert','-w',str(s),'-h',str(s),'/tmp/o.svg','-o',out],check=True)
    return np.array(Image.open(out).convert('RGBA'))
def eyecov(src,s,white=True):
    big=s*16
    subprocess.run(['rsvg-convert','-w',str(big),'-h',str(big),src,'-o','/tmp/b.png'],check=True)
    a=np.array(Image.open('/tmp/b.png').convert('RGBA')).astype(float)/255
    if white: eye=(a[...,:3].min(2)>0.5)&(a[...,3]>0.5)
    else:
        orb=orb_only(src,big,'/tmp/ob.png')[...,3]/255
        eye=(orb>0.5)&(a[...,3]<0.5)
    return eye.reshape(s,16,s,16).mean((1,3))
HAND16={4:(7,8),5:(7,8,9),6:(8,9,10),7:(9,10),2:(10,11),3:(10,11,12)}
HAND16R={4:(11,12,13),5:(12,13)}
def hand16():
    m=np.zeros((16,16),bool)
    for d in (HAND16,HAND16R):
        for y,xs in d.items():
            for x in xs: m[y,x]=True
    return m
def build(src,s,out,white=True,mask=None):
    base=orb_only(src,s,'/tmp/base.png').copy()
    a=np.clip((eyecov(src,s,white)-0.15)/0.5,0,1)  # contrast-boosted coverage: crisp but keeps the slant
    b=base.astype(float)
    if white: b[...,:3]=b[...,:3]*(1-a[...,None])+255*a[...,None]
    else: b[...,3]=b[...,3]*(1-a)
    base=b.round().astype(np.uint8)
    Image.fromarray(base).save(out)
build(str(_OUT/'mark-small.svg'),16,str(_OUT/'mark-16.png'))
build(str(_OUT/'mark-small.svg'),24,str(_OUT/'mark-24.png'))
build(str(_OUT/'mark-template.svg'),18,str(_OUT/'mark-template.png'),white=False)
build(str(_OUT/'mark-template.svg'),36,str(_OUT/'mark-template@2x.png'),white=False)
