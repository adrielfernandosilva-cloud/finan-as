"""Monta index.html: app.html + motor (engine.js) + cópia da série oficial do CDI."""
import json, pathlib
here = pathlib.Path(__file__).parent
app = (here / 'app.html').read_text()
eng = (here / 'engine.js').read_text().replace('</script', '<\\/script')
cdi = json.loads((here.parent / 'data' / 'cdi.json').read_text())
embed = json.dumps({'runs': cdi['runs'], 'meta': {'source': cdi['meta']['source'], 'fetchedAt': cdi['meta']['fetchedAt']}}, ensure_ascii=False).replace('<', '\\u003c')
assert '/*CDI_EMBED*/null' in app and '/*ENGINE*/' in app
out = app.replace('/*CDI_EMBED*/null', embed, 1).replace('/*ENGINE*/', eng, 1)
(here / 'index.html').write_text(out)
print('index.html', len(out))
