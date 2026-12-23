// Runs before `wrangler deploy`, see wrangler.jsonc. Docker leaves this folder out.
const page = Bun.file("dist/index.html");
const html = await page.text();
const tracker = `<script defer src="https://unami.rega.run/script.js" data-website-id="30f88df2-2ac0-4d47-b039-a25f2faa5f93" data-domains="uptime.brickkit.dev" data-exclude-hash="true" data-exclude-search="true"></script>`;
if (!html.includes(tracker)) await page.write(html.replace("</head>", `${tracker}</head>`));
