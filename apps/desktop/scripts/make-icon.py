import os
import sys
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]
sizes = [256, 128, 64, 48, 32, 16]
base = 256
img = Image.new("RGBA", (base, base), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)
# 扁平圆角深色底
draw.rounded_rectangle([8, 8, base - 8, base - 8], radius=56, fill=(17, 24, 39, 255))
# 蓝色竖条（品牌点缀）
draw.rounded_rectangle([36, 52, 58, 204], radius=11, fill=(37, 99, 235, 255))
# "AI" 字母
font = None
for candidate in [r"C:\Windows\Fonts\arialbd.ttf", r"C:\Windows\Fonts\segoeuib.ttf"]:
    try:
        font = ImageFont.truetype(candidate, 116)
        break
    except Exception:
        continue
if font is None:
    font = ImageFont.load_default()
text = "AI"
bbox = draw.textbbox((0, 0), text, font=font)
text_w = bbox[2] - bbox[0]
text_h = bbox[3] - bbox[1]
x = 78 + (150 - text_w) / 2
y = 128 - text_h / 2 - bbox[1]
draw.text((x, y), text, font=font, fill=(255, 255, 255, 255))

os.makedirs(os.path.dirname(out), exist_ok=True)
png_path = os.path.join(os.path.dirname(out), "icon.png")
img.save(png_path, "PNG")
imgs = [img.resize((size, size), Image.LANCZOS) for size in sizes]
imgs[0].save(out, format="ICO", sizes=[(s, s) for s in sizes], append_images=imgs[1:])
print(f"icon written: {out} ({os.path.getsize(out)} bytes)")
