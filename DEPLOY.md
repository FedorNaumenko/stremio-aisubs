# Deploying the AI Subtitles addon

Stremio requires **HTTPS** for remote addons, so the addon needs a public HTTPS URL
before a TV or phone can install it. Two ways to get one:

| | **A. Cloud VM** (below) | **B. Home machine + tunnel** ([jump](#option-b--run-at-home-behind-a-tunnel)) |
|---|---|---|
| Always on | yes | only while your machine is on |
| Setup | VM + firewall + DNS + Caddy | one command |
| Local Whisper (`transcribeProvider=local`) | too slow on a free VM | yes — free, private, no Groq quota |

**B is the quickest start**, and it's the only option that pairs with the local
whisper.cpp backend. Do A when you want it running with the machine off.

Whichever you pick, the one thing that must be right is **`BASE_URL`** — the addon
puts it into the subtitle-file URLs it hands Stremio, so it has to be the public
HTTPS URL, not `127.0.0.1`.

---

# Option A — cloud VM (Oracle Cloud Always Free)

A free **DuckDNS** subdomain + **Caddy** (automatic Let's Encrypt TLS) in front of the
Node app. Everything ships as Docker: `docker-compose.yml` (app + Caddy), `Caddyfile`,
and the existing `Dockerfile` (node:22-slim + ffmpeg, works on ARM).

## 1. Create the VM (Oracle Cloud Always Free)

1. Sign up at <https://www.oracle.com/cloud/free/> (a card is required for identity
   verification; Always Free resources are not charged).
2. **Compute → Instances → Create instance**:
   - Image: **Ubuntu 22.04** (or 24.04).
   - Shape: **Ampere A1 (ARM)** — change shape → "Ampere" → 1 OCPU / 6 GB is plenty
     (Always Free eligible).
   - Add your SSH public key.
   - Leave it on the default public subnet, **assign a public IPv4**.
3. Note the instance's **public IP**.

## 2. Open ports 80 and 443

Oracle blocks inbound traffic in **two** places — you must open both.

**a) VCN Security List (cloud firewall):** Networking → Virtual Cloud Networks →
your VCN → Security Lists → default → **Add Ingress Rules**:
- Source `0.0.0.0/0`, IP Protocol TCP, Destination port **80**
- Source `0.0.0.0/0`, IP Protocol TCP, Destination port **443**

**b) Instance firewall (Ubuntu images ship with iptables closed):**
```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

## 3. Point a DuckDNS subdomain at the VM

1. Go to <https://www.duckdns.org>, sign in, create a subdomain
   (e.g. `my-hebrew-subs`).
2. Set its IP to your VM's public IP. Your domain is
   `my-hebrew-subs.duckdns.org`.

## 4. Install Docker on the VM

```bash
ssh ubuntu@<PUBLIC_IP>
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 git
sudo usermod -aG docker $USER && newgrp docker   # run docker without sudo
```

## 5. Get the code onto the VM

Either `git clone` your repo, or copy this folder up with `scp`/`rsync`:
```bash
# from your Mac, in the project dir:
rsync -av --exclude node_modules --exclude .cache --exclude .git \
  ./ ubuntu@<PUBLIC_IP>:~/stremio-hebrew-subs/
```

## 6. Launch

On the VM, in the project directory:
```bash
export DOMAIN=my-hebrew-subs.duckdns.org   # your DuckDNS domain
docker compose up -d --build
```
Caddy will obtain a TLS certificate automatically (give it ~30s on first run).

Verify:
```bash
curl -sS https://$DOMAIN/manifest.json | head
docker compose logs -f app    # watch generation logs
```

## 7. Configure and install in Stremio

1. Open `https://my-hebrew-subs.duckdns.org/configure` in a browser.
2. Pick your **subtitle language**, fill in your **MediaFusion URL**, **Groq key**,
   **Gemini key**, and set **mode = transcribe** (or auto). Keys are encoded into the
   manifest URL — the **server stores no secrets**.
3. Copy the generated manifest URL (or click the `stremio://` install link), then
   install it in Stremio on your TV/phone.
4. Play something; pick **AI Subtitles**; after a moment **reselect**
   (Off → AI Subtitles) to fetch the generated file. With chunked transcription the
   start is ready within seconds and the rest fills in on each reselect.

---

# Option B — run at home behind a tunnel

Run the addon on a machine you already own and let a tunnel provide the public HTTPS
URL. No VM, no DNS, no firewall rules, no Caddy — the tunnel terminates TLS for you.
The trade-off is that **the machine must be awake while you watch**.

This is the setup to use with `transcribeProvider=local` (whisper.cpp): a laptop or
desktop has the CPU for it, a free VM does not, and it costs no Groq quota.

Start the addon first, on the machine that will host it:

```bash
npm install
npm start            # http://127.0.0.1:7700
```

## B1. Tailscale Funnel (recommended — the hostname is stable)

The URL never changes, so your Stremio install URL keeps working across restarts.

```bash
# once, on the host machine
tailscale funnel --bg 7700
tailscale funnel status        # prints https://<machine>.<tailnet>.ts.net
```

Then restart the addon with `BASE_URL` set to that hostname:

```bash
BASE_URL=https://<machine>.<tailnet>.ts.net npm start
```

Funnel exposes the port to the **public internet** (not just your tailnet) — which is
what Stremio needs. Anyone with the URL reaches your `/configure` page; they can't see
your keys (those live only in *your* install URL), but they could generate subtitles
using their own. Turn it off with `tailscale funnel --https=443 off`.

## B2. Cloudflare Tunnel

Quick, throwaway URL — no account needed, but **it changes every time you restart**,
which invalidates the install URL on your TV:

```bash
cloudflared tunnel --url http://localhost:7700     # prints https://<random>.trycloudflare.com
```

For a URL that survives restarts you need a Cloudflare account and a domain:

```bash
cloudflared tunnel login
cloudflared tunnel create aisubs
cloudflared tunnel route dns aisubs subs.example.com
cloudflared tunnel run --url http://localhost:7700 aisubs
```

Either way, restart the addon with the matching `BASE_URL`:

```bash
BASE_URL=https://subs.example.com npm start
```

## B3. Install in Stremio

Open `$BASE_URL/configure` (from any device), fill the form, and use the generated
manifest URL — same as step 7 above. Sanity check before touching the TV:

```bash
curl -sS $BASE_URL/manifest.json | head
```

> Keep the addon running in the background — `npm start` under `tmux`/`screen`, a
> `launchd`/`systemd` service, or Docker. Caddy isn't needed behind a tunnel, so start
> only the `app` service: `DOMAIN=<your-tunnel-host> docker compose up -d app`
> (compose derives `BASE_URL` from `DOMAIN`). Note the image has no whisper.cpp in it —
> use `npm start` on the host for `transcribeProvider=local`.

---

## Operations

- **Update after code changes:** re-sync the files, then `docker compose up -d --build`.
- **Logs:** `docker compose logs -f app` (resolve/transcribe/translate progress).
- **Cached subs** persist in `./cache` (mounted volume) across restarts.
- **Costs:** VM is free. Per title you pay only BYOK API usage — Gemini translation
  (~free tier) and Groq transcription ($0.04/hr of audio).
- **Security:** keep your MediaFusion URL private (it embeds your Real-Debrid token).
  `.env` and `test-config.json` are gitignored and excluded from the Docker image.
