# Deploying the Hebrew AI Subtitles addon (Oracle Cloud Always Free)

Goal: run the addon on an always-on free VM so it works on your TV/phone with your
Mac off. Stremio requires **HTTPS** for remote addons, so we use a free **DuckDNS**
subdomain + **Caddy** (automatic Let's Encrypt TLS) in front of the Node app.

Everything ships as Docker: `docker-compose.yml` (app + Caddy), `Caddyfile`, and the
existing `Dockerfile` (node:22-slim + ffmpeg, works on ARM).

---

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
2. Fill in your **MediaFusion URL**, **Groq key**, **Gemini key**, set **mode =
   transcribe** (or auto). Keys are encoded into the manifest URL — the **server
   stores no secrets**.
3. Copy the generated manifest URL (or click the `stremio://` install link), then
   install it in Stremio on your TV/phone.
4. Play something; pick **Hebrew AI Subtitles**; after a moment **reselect**
   (Off → Hebrew AI Subtitles) to fetch the generated file. With chunked
   transcription the start is ready within seconds and the rest fills in on each
   reselect.

---

## Operations

- **Update after code changes:** re-sync the files, then `docker compose up -d --build`.
- **Logs:** `docker compose logs -f app` (resolve/transcribe/translate progress).
- **Cached subs** persist in `./cache` (mounted volume) across restarts.
- **Costs:** VM is free. Per title you pay only BYOK API usage — Gemini translation
  (~free tier) and Groq transcription ($0.04/hr of audio).
- **Security:** keep your MediaFusion URL private (it embeds your Real-Debrid token).
  `.env` and `test-config.json` are gitignored and excluded from the Docker image.
