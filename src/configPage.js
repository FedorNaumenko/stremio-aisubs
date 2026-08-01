'use strict';

const { FIELDS } = require('./config');

function fieldHtml(f) {
  const id = `f_${f.key}`;
  const help = f.help ? `<small>${f.help}</small>` : '';
  if (f.type === 'select') {
    const opts = (f.options || []).map((o) => `<option value="${o}">${(f.labels && f.labels[o]) || o}</option>`).join('');
    return `<label for="${id}">${f.label}</label><select id="${id}" data-key="${f.key}">${opts}</select>${help}`;
  }
  const inputType = f.type === 'password' ? 'password' : 'text';
  const ph = f.placeholder ? ` placeholder="${f.placeholder}"` : '';
  return `<label for="${id}">${f.label}</label><input id="${id}" data-key="${f.key}" type="${inputType}"${ph}/>${help}`;
}

function configPage() {
  const fields = FIELDS.map(fieldHtml).join('\n');
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>AI Subtitles — Configure</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; background:#14151a; color:#e7e7ea; }
  h1 { font-size: 1.4rem; }
  label { display:block; margin-top: 1rem; font-weight:600; }
  input, select { width:100%; padding:.5rem; margin-top:.25rem; border-radius:6px; border:1px solid #333; background:#1d1f27; color:#e7e7ea; box-sizing:border-box; }
  small { color:#8b8f9c; display:block; margin-top:.25rem; }
  button { margin-top:1.5rem; padding:.7rem 1.2rem; border:0; border-radius:6px; background:#6c5ce7; color:#fff; font-size:1rem; cursor:pointer; }
  #out { margin-top:1.5rem; display:none; }
  #out a { color:#8c7bff; word-break:break-all; }
  code { background:#1d1f27; padding:.3rem; border-radius:4px; display:block; word-break:break-all; margin-top:.5rem; }
</style></head>
<body>
<h1>AI Subtitles</h1>
<p>Pick a subtitle language and enter your keys (stored only in your install URL).
Then install in Stremio.</p>
<form id="cfg">${fields}</form>
<button onclick="gen()">Generate install link</button>
<div id="out">
  <p><a id="install" href="#">▶ Install in Stremio</a></p>
  <p>Or paste this URL into Stremio's "Add addon":</p>
  <code id="url"></code>
</div>
<script>
function gen() {
  var cfg = {};
  document.querySelectorAll('[data-key]').forEach(function(el){
    if (el.value) cfg[el.dataset.key] = el.value;
  });
  var seg = encodeURIComponent(JSON.stringify(cfg));
  var origin = window.location.origin;
  var manifest = origin + '/' + seg + '/manifest.json';
  document.getElementById('url').textContent = manifest;
  var a = document.getElementById('install');
  a.href = manifest.replace(/^https?:/, 'stremio:');
  document.getElementById('out').style.display = 'block';
}
</script>
</body></html>`;
}

module.exports = { configPage };
