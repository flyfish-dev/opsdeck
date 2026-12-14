#!/usr/bin/env python3
"""Publish the reviewed guide and its real screenshots; optionally export a PDF.

The website build uses Python's standard library only. PDF export additionally
uses reportlab, PyMuPDF's built-in Droid Sans Fallback TrueType font, and the
runtime's DejaVu Sans for symbols. Both fonts are subset-embedded; no reader-side
CJK installation is required. Their notices travel inside the PDF. No application
data or customer records are read by this generator.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import io
import json
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "docs/USER_GUIDE.md"
PUBLIC = ROOT / "website/public/manual"

CSS = """
:root{font-family:Inter,'Noto Sans CJK SC','Microsoft YaHei',sans-serif;color:#263b31;background:#f7f8f4;line-height:1.8;font-size:16px}
*{box-sizing:border-box}body{margin:0}a{color:#246849;text-underline-offset:3px}header{padding:20px 5vw;border-bottom:1px solid #dfe6dd;background:#fff;display:flex;align-items:center;gap:22px;flex-wrap:wrap}header strong{font-size:21px;margin-right:auto}header a{font-size:14px}nav{position:sticky;top:24px;align-self:start;max-height:94vh;overflow:auto;padding:22px;background:#eef3ed;border-radius:14px}nav a{display:block;font-size:13px;line-height:1.6;margin:0 0 11px;color:#415a4c;text-decoration:none}nav a:hover{text-decoration:underline}.layout{display:grid;grid-template-columns:240px minmax(0,1fr);gap:34px;max-width:1520px;margin:auto;padding:36px 4vw}main{min-width:0;background:#fff;border:1px solid #e4e9e0;border-radius:16px;padding:30px 42px}h1{font-size:32px;line-height:1.3;letter-spacing:-.5px;margin-top:0}h2{font-size:23px;line-height:1.45;border-top:1px solid #e2e8df;padding-top:28px;margin-top:40px;scroll-margin-top:24px}h3{font-size:18px;margin-top:25px}p,li{font-size:15px}li{margin-bottom:7px}table{border-collapse:collapse;width:100%;font-size:13px;margin:20px 0;overflow-wrap:anywhere}th,td{border:1px solid #dbe3d8;text-align:left;vertical-align:top;padding:10px 13px}th{background:#edf3ec;color:#1c5036}tr:nth-child(even) td{background:#fafbf8}figure{margin:26px 0}figure img{display:block;width:100%;height:auto;border:1px solid #dce5d8;border-radius:8px}figcaption{font-size:12px;color:#65796a;margin-top:8px}blockquote{border-left:3px solid #659878;margin:20px 0;padding:9px 18px;background:#f1f6ee}code{font-family:'DejaVu Sans Mono',monospace;font-size:.9em;background:#f0f3ed;padding:2px 5px;border-radius:3px}pre{white-space:pre-wrap;word-break:break-word;background:#f0f3ed;border-radius:8px;padding:18px;font-size:12px}footer{padding:28px 5vw;color:#65796a;font-size:12px}.meta{color:#65796a;font-size:13px}hr{border:0;border-top:1px solid #e1e7dc;margin:30px 0}@media(max-width:900px){.layout{display:block;padding:15px}nav{position:static;max-height:250px;margin-bottom:18px}main{padding:24px 18px}h1{font-size:26px}}@media print{nav,header{display:none}.layout{display:block;padding:0}main{border:0;padding:0}figure,table{break-inside:avoid}h2,h3{break-after:avoid}a{color:inherit}body{background:#fff}}
"""


def inline(text: str, pdf: bool = False) -> str:
    text = html.escape(text)
    text = re.sub(r"`([^`]+)`", r"<font color='#365946'>\1</font>" if pdf else r"<code>\1</code>", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>" if pdf else r"<strong>\1</strong>", text)
    def link(match):
        label, target = match.group(1), html.unescape(match.group(2))
        if not re.match(r"^(https?://|#|[a-zA-Z0-9_./-]+$)", target):
            return label
        if pdf and not target.startswith(('http://', 'https://')):
            return label
        if not target.startswith(('http://', 'https://', '#', '/')):
            target = 'https://github.com/flyfish-dev/opsdeck/blob/main/docs/' + target
        return f'<a href="{html.escape(target, quote=True)}">{label}</a>'
    return re.sub(r"\[([^\]]+)\]\(([^)]+)\)", link, text)


def parse(text: str):
    text = re.sub(r"<!--[\s\S]*?-->", "", text)
    lines = text.splitlines(); blocks = []; i = 0
    while i < len(lines):
        line = lines[i].strip()
        if not line:
            i += 1; continue
        if line.startswith('```'):
            code = []; i += 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code.append(lines[i]); i += 1
            blocks.append(('code', '\n'.join(code))); i += 1; continue
        match = re.match(r'^(#{1,6})\s+(.+)$', line)
        if match:
            blocks.append(('heading', len(match[1]), match[2])); i += 1; continue
        match = re.match(r'^!\[([^\]]*)\]\(([^)]+)\)$', line)
        if match:
            blocks.append(('image', match[1], match[2])); i += 1; continue
        if re.match(r'^[-*_]{3,}$', line):
            blocks.append(('rule',)); i += 1; continue
        if line.startswith('|') and i+1 < len(lines) and re.match(r'^\s*\|[\s|:-]+\|\s*$', lines[i+1]):
            rows = [[v.strip() for v in line.strip('|').split('|')]]; i += 2
            while i < len(lines) and lines[i].strip().startswith('|'):
                rows.append([v.strip() for v in lines[i].strip().strip('|').split('|')]); i += 1
            blocks.append(('table', rows)); continue
        match = re.match(r'^(?:[-*]|\d+\.)\s+(.+)$', line)
        if match:
            ordered = bool(re.match(r'^\d+\.', line)); items = []
            while i < len(lines):
                item = re.match(r'^(?:[-*]|\d+\.)\s+(.+)$', lines[i].strip())
                if not item: break
                items.append(item[1]); i += 1
            blocks.append(('list', ordered, items)); continue
        if line.startswith('>'):
            items = []
            while i < len(lines) and lines[i].strip().startswith('>'):
                items.append(lines[i].strip().lstrip('>').strip()); i += 1
            blocks.append(('quote', ' '.join(items))); continue
        paragraph = [line]; i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r'^(#|!\[|\||>|```|[-*] |\d+\. )', lines[i].strip()):
            paragraph.append(lines[i].strip()); i += 1
        blocks.append(('paragraph', ' '.join(paragraph)))
    return blocks


def picture(relative: str) -> Path:
    path = (SOURCE.parent / relative).resolve()
    allowed = (SOURCE.parent / 'user-guide/screenshots').resolve()
    if not path.is_relative_to(allowed) or path.suffix.lower() not in ('.jpg', '.jpeg', '.png') or not path.is_file():
        raise ValueError(f'Missing verified screenshot: {relative}')
    return path


def render_html(blocks, embedded: bool):
    parts = []; toc = []; headings = 0
    for b in blocks:
        kind = b[0]
        if kind == 'heading':
            headings += 1; anchor = f'section-{headings}'
            parts.append(f'<h{b[1]} id="{anchor}">{inline(b[2])}</h{b[1]}>')
            if b[1] == 2: toc.append(f'<a href="#{anchor}">{html.escape(b[2])}</a>')
        elif kind == 'image':
            p = picture(b[2]); src = 'images/' + p.name
            if embedded:
                mime = 'image/png' if p.suffix.lower() == '.png' else 'image/jpeg'
                src = f'data:{mime};base64,' + base64.b64encode(p.read_bytes()).decode()
            parts.append(f'<figure><a href="{src}"><img src="{src}" alt="{html.escape(b[1], quote=True)}" loading="lazy"></a><figcaption>{html.escape(b[1])}</figcaption></figure>')
        elif kind == 'table':
            rows = b[1]; chunks = ['<table><thead><tr>' + ''.join('<th>'+inline(x)+'</th>' for x in rows[0]) + '</tr></thead><tbody>']
            for row in rows[1:]: chunks.append('<tr>' + ''.join('<td>'+inline(x)+'</td>' for x in row) + '</tr>')
            parts.append(''.join(chunks)+'</tbody></table>')
        elif kind == 'list':
            tag = 'ol' if b[1] else 'ul'; parts.append(f'<{tag}>'+''.join('<li>'+inline(x)+'</li>' for x in b[2])+f'</{tag}>')
        elif kind == 'code': parts.append('<pre>'+html.escape(b[1])+'</pre>')
        elif kind == 'quote': parts.append('<blockquote>'+inline(b[1])+'</blockquote>')
        elif kind == 'rule': parts.append('<hr>')
        else: parts.append('<p>'+inline(b[1])+'</p>')
    style = '<style>'+CSS+'</style>' if embedded else '<link rel="stylesheet" href="manual.css">'
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpsDeck 图文操作手册</title>'+style+'</head><body><header><strong>OpsDeck 图文操作手册</strong><a href="https://opsdeck.flyfish.group/">主站</a><a href="https://opsdeck.flyfish.group/demo/">在线演示</a><a href="https://opsdeck.flyfish.group/download">下载应用</a></header><div class="layout"><nav aria-label="手册目录">'+''.join(toc)+'</nav><main>'+''.join(parts)+'</main></div><footer>截图来自独立虚构账套的真实界面。演示数据不用于真实申报。适用版本与实际功能范围以本手册说明为准。</footer></body></html>'


def render_pdf(blocks, target: Path):
    import fitz
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_LEFT
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle, Image, PageBreak, Flowable

    # The installed Noto CJK collections use CFF outlines, which ReportLab's
    # TTFont cannot embed. MuPDF already supplies this actual TrueType font:
    # https://pymupdf.readthedocs.io/en/latest/classes/font.html#Font.buffer
    # Android's font README and NOTICE identify its Apache-2.0 license:
    # https://android.googlesource.com/platform/frameworks/base/+/289cc8e/data/fonts/README.txt
    # https://android.googlesource.com/platform/frameworks/base/+/289cc8e/data/fonts/NOTICE
    font_name, symbol_name = 'OpsDeckCJK', 'OpsDeckSymbols'
    source_font = fitz.Font('cjk')
    if source_font.name != 'Droid Sans Fallback Regular':
        raise RuntimeError('The runtime CJK font changed; verify its format and license before PDF export.')
    cjk = TTFont(font_name, io.BytesIO(source_font.buffer))
    symbol_path = Path('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
    symbol_notice = Path('/usr/share/doc/fonts-dejavu-core/copyright')
    apache_license = Path('/usr/share/common-licenses/Apache-2.0')
    if not symbol_path.is_file() or not symbol_notice.is_file() or not apache_license.is_file():
        raise RuntimeError('PDF export needs the document runtime DejaVu Sans font and its license notices; no unembedded fallback is allowed.')
    symbols = TTFont(symbol_name, str(symbol_path))
    for font in (cjk, symbols):
        pdfmetrics.registerFont(font)
        # The previous guide used one face for all weights; preserve that layout.
        pdfmetrics.registerFontFamily(font.fontName, normal=font.fontName, bold=font.fontName, italic=font.fontName, boldItalic=font.fontName)

    def strings(value):
        if isinstance(value, str):
            yield value
        elif isinstance(value, (list, tuple)):
            for item in value:
                yield from strings(item)
    needed = set(''.join(strings(blocks)) + 'OpsDeck 图文操作手册 | 虚构账套实拍0123456789')
    fallback = {char for char in needed if not char.isspace() and not cjk.face.charToGlyph.get(ord(char))}
    unsupported = sorted(char for char in fallback if not symbols.face.charToGlyph.get(ord(char)))
    if unsupported:
        raise ValueError('PDF fonts do not cover source characters: ' + ', '.join(f'U+{ord(char):04X} {char}' for char in unsupported))

    def pdf_text(text, formatting=True):
        markup = inline(text, True) if formatting else html.escape(text)
        # Only replace visible text, never link attributes or generated markup.
        return ''.join(part if part.startswith('<') else ''.join(
            f'<font name="{symbol_name}">{char}</font>' if char in fallback else char
            for char in part) for part in re.split(r'(<[^>]*>)', markup))

    font_notices = (
        'OpsDeck illustrated guide - embedded font notices\n\n'
        'Droid Sans Fallback Regular, obtained from the installed MuPDF runtime.\n'
        'Copyright (c) 2005-2008, The Android Open Source Project.\n'
        'Licensed under Apache License 2.0. Source notice:\n'
        'https://android.googlesource.com/platform/frameworks/base/+/289cc8e/data/fonts/NOTICE\n'
        'ReportLab generated character subsets for this PDF; outlines were not edited.\n\n'
        + apache_license.read_text(encoding='utf-8') + '\n\n'
        'DejaVu Sans (symbol fallback), from the installed fonts-dejavu-core package.\n'
        'ReportLab generated a character subset for this PDF; outlines were not edited.\n\n'
        + symbol_notice.read_text(encoding='utf-8').split('Files: debian/*', 1)[0]
    )
    page_width, page_height = landscape(A4); width = page_width-84
    # SimpleDocTemplate's frame adds six points of padding on each side.
    # Measure captions within that frame so the figure is kept on one page.
    frame_width = width-12
    frame_height = page_height-35-42-12
    base = dict(fontName=font_name, wordWrap='CJK', textColor=colors.HexColor('#233b2e'))
    body = ParagraphStyle('Body', fontSize=11.5, leading=18, spaceAfter=9, **base)
    small = ParagraphStyle('Small', fontSize=9, leading=14, spaceAfter=7, **base)
    heads = {n:ParagraphStyle(f'H{n}', fontSize={1:24,2:18,3:14}.get(n,12), leading={1:32,2:25,3:21}.get(n,18), spaceBefore=12, spaceAfter=10, keepWithNext=True, **base) for n in range(1,7)}

    class GuideFigure(Flowable):
        """Keep a real screenshot and its measured caption on the same page."""
        def __init__(self, path, text):
            super().__init__()
            self.image = Image(str(path))
            self.caption = Paragraph(pdf_text(text, False), small)
            self.filename = path.name

        def wrap(self, available_width, available_height):
            self.width = min(frame_width, available_width)
            _, self.caption_height = self.caption.wrap(self.width, frame_height)
            full_image_height = frame_height-self.caption_height-small.spaceAfter-8-2
            # Long prose belongs in the body, not an ever-smaller screenshot.
            if full_image_height < frame_height*.65:
                raise ValueError(f'Screenshot caption is too long for a readable figure: {self.filename}')
            # A short preceding paragraph can share the page. Less than 80%
            # of a page is insufficient: return the full height and let the
            # layout engine move the intact figure to the next page.
            minimum_budget = max(frame_height*.8, frame_height*.65+self.caption_height+small.spaceAfter+8+2)
            budget = min(frame_height, available_height) if available_height >= minimum_budget else frame_height
            image_height = budget-self.caption_height-small.spaceAfter-8-2
            ratio = min(self.width/self.image.imageWidth, image_height/self.image.imageHeight)
            self.image.drawWidth = self.image.imageWidth*ratio
            self.image.drawHeight = self.image.imageHeight*ratio
            self.height = self.image.drawHeight+8+self.caption_height+small.spaceAfter
            return self.width, self.height

        def draw(self):
            self.image.drawOn(self.canv, (self.width-self.image.drawWidth)/2, self.caption_height+small.spaceAfter+8)
            self.caption.drawOn(self.canv, 0, small.spaceAfter)

    story = []
    for b in blocks:
        kind=b[0]
        if kind=='heading':
            story.append(Paragraph(pdf_text(b[2]), heads[b[1]]))
        elif kind=='image':
            story.extend([GuideFigure(picture(b[2]), b[1]), PageBreak()])
        elif kind=='table':
            count=len(b[1][0]); rows=[[Paragraph(pdf_text(cell),small) for cell in (row+['']*count)[:count]] for row in b[1]]
            weights={2:[.27,.73],3:[.24,.39,.37],4:[.17,.27,.28,.28]}.get(count,[1/count]*count)
            table=Table(rows,colWidths=[width*x for x in weights],repeatRows=1,hAlign='LEFT')
            table.setStyle(TableStyle([('FONTNAME',(0,0),(-1,-1),font_name),('BACKGROUND',(0,0),(-1,0),colors.HexColor('#edf3ec')),('GRID',(0,0),(-1,-1),.4,colors.HexColor('#d7e0d2')),('VALIGN',(0,0),(-1,-1),'TOP'),('LEFTPADDING',(0,0),(-1,-1),9),('RIGHTPADDING',(0,0),(-1,-1),9),('TOPPADDING',(0,0),(-1,-1),7),('BOTTOMPADDING',(0,0),(-1,-1),6)]));story.extend([table,Spacer(1,11)])
        elif kind=='list':
            for i,item in enumerate(b[2],1): story.append(Paragraph(f'{i}. ' if b[1] else '- ' , body) if not item else Paragraph((f'{i}. ' if b[1] else '- ')+pdf_text(item),body))
        elif kind=='code': story.append(Paragraph(pdf_text(b[1], False).replace('\n','<br/>'),small))
        elif kind=='rule': story.append(Spacer(1,12))
        else: story.append(Paragraph(pdf_text(b[1]),body))
    # Consecutive figures must not introduce empty pages.
    compact = []
    for item in story:
        if isinstance(item, PageBreak) and (not compact or isinstance(compact[-1], PageBreak)):
            continue
        compact.append(item)
    story = compact
    # Avoid a blank closing page when the source ends with a screenshot.
    while story and isinstance(story[-1],PageBreak): story.pop()
    def footer(canvas, doc):
        canvas.saveState();canvas.setStrokeColor(colors.HexColor('#d8e1d3'));canvas.line(42,31,page_width-42,31);canvas.setFont(font_name,9);canvas.setFillColor(colors.HexColor('#607564'));canvas.drawString(42,19,'OpsDeck 图文操作手册  |  虚构账套实拍');canvas.drawRightString(page_width-42,19,str(doc.page));canvas.restoreState()
    class GuideDocument(SimpleDocTemplate):
        outline_counter = 0
        def afterFlowable(self, flowable):
            if isinstance(flowable, Paragraph) and flowable.style.name in ('H1', 'H2'):
                self.outline_counter += 1
                key = f'guide-section-{self.outline_counter}'
                self.canv.bookmarkPage(key)
                self.canv.addOutlineEntry(flowable.getPlainText(), key, 0 if flowable.style.name == 'H1' else 1, False)
    document=GuideDocument(str(target),pagesize=landscape(A4),rightMargin=42,leftMargin=42,topMargin=35,bottomMargin=42,title='OpsDeck 图文操作手册',author='飞鱼软件开发工作室',initialFontName=font_name)
    document.build(story,onFirstPage=footer,onLaterPages=footer)
    # Keep font attribution with a standalone PDF without adding manual pages.
    with fitz.open(target) as output:
        output.embfile_add('OpsDeck-font-notices.txt', font_notices.encode('utf-8'),
                          filename='OpsDeck-font-notices.txt', desc='Licenses and notices for embedded font subsets')
        output.saveIncr()


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--website',action='store_true');parser.add_argument('--html',type=Path);parser.add_argument('--pdf',type=Path);args=parser.parse_args()
    source_text=SOURCE.read_text(encoding='utf-8')
    if re.search(r'<!--\s*SCREENSHOT:', source_text):
        raise ValueError('Screenshot placeholders remain; capture and review every required screen before publishing.')
    blocks=parse(source_text); images=[picture(b[2]) for b in blocks if b[0]=='image']
    if not images: raise ValueError('The complete illustrated guide must contain real screenshots.')
    unique_images=list(dict.fromkeys(images))
    plan_path=SOURCE.with_name('USER_GUIDE_SCREENSHOT_PLAN.json')
    if plan_path.is_file():
        plan=json.loads(plan_path.read_text(encoding='utf-8'))
        required={entry['file'] for entry in plan['screenshots'] if entry.get('required')}
        missing=required-{p.name for p in unique_images}
        if missing: raise ValueError('Required screenshots are not included in the guide: '+', '.join(sorted(missing)))
    if args.website:
        (PUBLIC/'images').mkdir(parents=True,exist_ok=True)
        for p in unique_images: shutil.copyfile(p,PUBLIC/'images'/p.name)
        (PUBLIC/'index.html').write_text(render_html(blocks,False),encoding='utf-8');(PUBLIC/'manual.css').write_text(CSS,encoding='utf-8')
        receipt={'sourceSha256':hashlib.sha256(SOURCE.read_bytes()).hexdigest(),'imagePlacements':len(images),'screenshots':[{'file':p.name,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'size':p.stat().st_size} for p in unique_images]}
        (PUBLIC/'manifest.json').write_text(json.dumps(receipt,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    if args.html:
        args.html.parent.mkdir(parents=True,exist_ok=True);args.html.write_text(render_html(blocks,True),encoding='utf-8')
    if args.pdf:
        args.pdf.parent.mkdir(parents=True,exist_ok=True);render_pdf(blocks,args.pdf)
    print(json.dumps({'screenshots':len(unique_images),'imagePlacements':len(images),'website':args.website,'html':str(args.html) if args.html else None,'pdf':str(args.pdf) if args.pdf else None}))

if __name__=='__main__': main()
