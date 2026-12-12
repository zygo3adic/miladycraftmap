#!/usr/bin/env python3
"""Render an FTB Chunks client map cache into one 1:1 PNG for make-tiles.py.

FTB Chunks keeps what a client has explored under
`.minecraft/local/ftbchunks/data/<server-uuid>/<dimension>/`, one zip per
512x512-block region named `<RX+60000 hex>-<RZ+60000 hex>.zip`. Each zip holds
data.png (height in the high 16 bits, water/light/biome in the low 16),
blocks.png (RGB = an id from the server folder's block_map.txt) and
grass/foliage/water.png biome tints. Block colours here are an approximation
from block names, since the game's textures aren't available offline.

The output is region-aligned like stitch-journeymap.py's, so the origin is a
multiple of 512 and is printed at the end. Unexplored ground gets the same
near-black backdrop.

Usage: python render-ftbchunks.py <server-dir> <dimension-folder> <out.png> [x0 z0 x1 z1]
  e.g. python render-ftbchunks.py ".../ftbchunks/data/f4ffa298-..." miladycraft_manor \
         frontend/public/MAPBALL.png -256 -448 208 128

The optional box crops to those world coordinates (x1/z1 exclusive), which is
how the Grand Ball map shows only the manor grounds rather than the ragged
edge of what one client happened to explore. Keep it chunk-aligned (multiples
of 16). Unexplored ground inside a box is filled with plain snow rather than
the backdrop, since a box is a deliberate frame and the manor is snowbound:
a black notch in a corner reads as a hole, snow reads as more ground.
"""
import sys,zipfile,glob,io,os
import numpy as np
from PIL import Image
srv,dim,out=sys.argv[1],sys.argv[2],sys.argv[3]
box=[int(v) for v in sys.argv[4:8]] if len(sys.argv)>=8 else None
# keyword -> colour; first match wins
RULES=[
('snow_block',0xF8FCFC),('snowman',0xF0F4F4),('snow_covered',0xE8F0F0),('snowrealmagic',0xF4F8F8),('snowy_plant',0xF0F4F4),(':snow',0xFAFEFE),
('packed_ice',0x8DB4F5),('ice',0x9EC2FA),('frozen',0xC8E0F0),
('glow_lights_red',0xE03030),('glow_lights_green',0x40C040),('glow_lights_blue',0x4060F0),('glow_lights_light_blue',0x70C0F0),('glow_lights_magenta',0xD050C0),('glow_lights_orange',0xF09030),('glow_lights_yellow',0xF0E040),('glow_lights_white',0xFFFFF0),('glow_lights',0xE0A0E0),('multicolor_lights',0xE0A040),
('christmas_tree',0x2F5A2A),('winter_tree',0x2F5A2A),('pine',0x2F5A2A),('wreath',0x3A6A30),
('present',0xC03040),('candy_cane',0xE04040),
('manor_lawn',0x5C9A3A),('lawn',0x5C9A3A),
('water_cauldron',0x3F76E4),('cauldron',0x4A4A4A),
('red_stained',0xA03030),('blue_stained',0x3040A0),('green_stained',0x507030),('light_blue_stained',0x6090C8),('lime_stained',0x80C030),('magenta_stained',0xB050B0),('pink_stained',0xE090B0),('purple_stained',0x7040A0),('yellow_stained',0xE0D040),('white_stained',0xF0F0F0),('glass',0xC8DCE0),
('white_concrete_powder',0xE2E4E4),('white_concrete',0xCFD5D6),('light_gray_concrete',0x7D7D73),('gray_concrete',0x36393D),('black_concrete',0x080A0F),('red_concrete',0x8E2121),('green_concrete',0x495B24),('blue_concrete',0x2C2E8F),('light_blue_concrete',0x2389C6),('orange_concrete',0xE06100),('yellow_concrete',0xF0AF15),('purple_concrete',0x64209C),
('white_terracotta',0xD1B2A1),('red_terracotta',0x8F3D2E),('blue_terracotta',0x4A3B5B),('green_terracotta',0x4C532A),('orange_terracotta',0xA15325),('purple_terracotta',0x764656),('cyan_terracotta',0x575B5B),
('white_wool',0xE9ECEC),('white_carpet',0xE9ECEC),('gray_wool',0x3E4447),('green_wool',0x546D1B),('red_wool',0xA02722),('red_carpet',0xA02722),('ruby',0x9B1B30),('sapphire',0x203A8A),
('moss',0x596E2D),('podzol',0x5B3F1C),('coarse_dirt',0x77553B),('farmland',0x4A2E1A),('dirt',0x866043),('mud',0x3C393D),('gravel',0x837F7E),('red_sand',0xBE6621),('sand',0xDBCFA3),('clay',0xA0A6B3),
('grass_block','G'),('frozen_grass',0xB8D0C0),('vine','F'),('lily_pad','F'),('leaves','F'),
('rose_bush',0x3A6A20),('tulip',0xC03020),('orchid',0x30A0E0),('dandelion',0xE0D020),('flower',0xD0C0E0),('azalea',0x5A7A30),('sugar_cane',0x8AB060),('bamboo_mosaic',0xC0AD50),('bamboo_planks',0xC4AF52),('stripped_bamboo',0xC0AD50),('bamboo',0x6E9A2A),('dead_bush',0x8A6A3A),
('dark_oak',0x3F2A16),('spruce_log',0x3A2614),('spruce_wood',0x3A2614),('spruce',0x725431),('birch',0xC4B07A),('oak',0xA2834F),('mangrove_roots',0x4A3A2A),('mangrove',0x753C30),('tatami',0xC0B070),('bookshelf',0x6B5232),
('gold',0xF6D03E),('iron_block',0xDCDCDC),('iron',0xA8A8A8),('copper',0x529C80),('coal',0x1E1E1E),('hazard',0xE0B020),('plating',0x7A7E82),('sheet_metal',0x9A9EA0),('tread',0x8A8E92),('lightning_rod',0xC06040),('chimney',0x6A4A3A),('hopper',0x404040),
('sea_lantern',0xACC8BE),('froglight',0xF0E0B0),('shroomlight',0xF09040),('lantern',0x6A5A40),('lamp',0xE0C080),('candle',0xE0D0B0),('torch',0xC03020),('campfire',0x6A4A2A),('magma',0x8E3F1F),
('smooth_quartz',0xEDE6DF),('quartz',0xEBE5DE),('calcite',0xDFE0DC),('prismarine',0x4A8A7A),('bone_block',0xE0DCC8),('diorite',0xBDBCBD),('granite',0x9A6A55),('polished_andesite',0x848686),('andesite',0x888889),('tuff',0x6C6D66),
('deepslate',0x505052),('blackstone',0x2A2328),('basalt',0x515156),('obsidian',0x14121E),('onyx',0x2A2A30),('marble',0x1A1A1A),('netherrack',0x6F3533),('dripstone',0x866B5C),
('brick',0x966253),('mossy_cobble',0x6E7A60),('mossy_stone',0x737A68),('cobble',0x7F7F7F),('smooth_stone',0xA0A0A0),('stone_brick',0x7A7A7A),('stone',0x7D7D7D),('terracotta',0x985E43),
('daub',0xD8D0C0),('tile',0xC8C0B8),('sofa',0xE8E0D0),('table',0x6A4A2A),('bench',0x6A5030),('chair',0x5A3A20),('stool',0x303030),('television',0x202020),('tv',0x202020),('counter',0x725431),('cabinet',0x725431),('desk',0x3F2A16),('fence',0x8A8A8A),('crate',0x8A6A3A),('board',0x9A7A4A),('stove',0x606060),('block',0xB09070),
]
def colour(name):
    for k,c in RULES:
        if k in name: return c
    return 0x8C8C8C
bm={}
for l in open(os.path.join(srv,'block_map.txt')):
    h,n=l.split(); bm[int(h[1:],16)]=n
zips=glob.glob(os.path.join(srv,dim,'*.zip'))
def rc(s): return int(s,16)-60000
coords=[(rc(os.path.basename(z)[:5]),rc(os.path.basename(z)[6:11]),z) for z in zips]
x0=min(c[0] for c in coords); x1=max(c[0] for c in coords); z0=min(c[1] for c in coords); z1=max(c[1] for c in coords)
W=(x1-x0+1)*512; H=(z1-z0+1)*512
img=np.zeros((H,W,4),np.uint8); hm=np.full((H,W),-32768,np.int32)
def arr(zf,n): return np.array(Image.open(io.BytesIO(zf.read(n))).convert('RGBA'),np.uint32)
for rx,rz,z in coords:
    zf=zipfile.ZipFile(z)
    d=arr(zf,'data.png'); argb=(d[...,3]<<24)|(d[...,0]<<16)|(d[...,1]<<8)|d[...,2]
    height=((argb>>16)&0xFFFF).astype(np.int32); height[height>=32768]-=65536
    wl=argb&0xFFFF; waterbit=(wl>>15)&1
    b=arr(zf,'blocks.png'); bid=(b[...,0]<<16)|(b[...,1]<<8)|b[...,2]
    tint={}
    for n in ('grass','foliage','water'):
        t=arr(zf,n+'.png'); tint[n]=np.stack([t[...,0],t[...,1],t[...,2]],-1).astype(np.float32)
    rgb=np.zeros((512,512,3),np.float32)

    for v in np.unique(bid):
        c=colour(bm.get(int(v),"?"))
        m=bid==v
        if c=='G': rgb[m]=tint['grass'][m]
        elif c=='F': rgb[m]=tint['foliage'][m]
        else: rgb[m]=[(c>>16)&255,(c>>8)&255,c&255]
    wm=waterbit==1
    rgb[wm]=rgb[wm]*0.35+tint['water'][wm]*0.65
    known=bid!=0
    oy=(rz-z0)*512; ox=(rx-x0)*512
    img[oy:oy+512,ox:ox+512,:3]=np.clip(rgb,0,255).astype(np.uint8)
    img[oy:oy+512,ox:ox+512,3]=np.where(known,255,0)
    hm[oy:oy+512,ox:ox+512]=np.where(known,height,-32768)
# relief shading vs north-west neighbour
f=img[...,:3].astype(np.float32)
nb=np.roll(np.roll(hm,1,0),1,1)
diff=np.where((hm>-32768)&(nb>-32768),hm-nb,0)
shade=1+np.clip(diff,-4,4)*0.06
f*=shade[...,None]
img[...,:3]=np.clip(f,0,255).astype(np.uint8)
BACKDROP = (10, 10, 18)  # same as stitch-journeymap.py: unexplored, not ocean
SNOW = (246, 250, 250)   # unexplored inside a crop box -- see the docstring
a=img[...,3:4].astype(np.float32)/255
fill=SNOW if box else BACKDROP
rgb=img[...,:3].astype(np.float32)*a+np.array(fill,np.float32)*(1-a)
out_img=Image.fromarray(rgb.astype(np.uint8),'RGB')
ox,oz=x0*512,z0*512
if box:
    bx0,bz0,bx1,bz1=box
    out_img=out_img.crop((bx0-ox,bz0-oz,bx1-ox,bz1-oz))
    ox,oz=bx0,bz0
out_img.save(out,optimize=True)
print(out,'size',out_img.width,'x',out_img.height)
print('origin (set as the instance origin):','X',ox,'Z',oz)
