# StarBump ★

Ek chhota, fast, zero-dependency **real-time multiplayer browser game** jo seedha **GitHub + Render** (Free tier) pe deploy ho jata hai!

## Aur kuch chahiye?
**Nahi!** Sirf **GitHub** (code store + auto-deploy) aur **Render** (free hosting + WebSockets + HTTPS/`wss://`) kaafi hai.
- Koi database nahi chahiye (rooms memory me chalte hain).
- Koi npm/pip package install nahi karna padta (pure Python 3 standard library).
- Koi paid domain nahi chahiye — Render free URL deta hai (`https://starbump-game.onrender.com`).

> **Note:** Render Free tier ~15 min inactivity ke baad sleep ho jata hai, isliye first visit pe ~30–50 sec wake-up time lag sakta hai. Low ping (India se ~40–70ms) ke liye Render region **Singapore** choose karo (`render.yaml` me already set hai).

## Features
- Real-time multiplayer (1–8 players per room)
- **Play Public** lobby (solo ho to automatically 3 bots aa jate hain)
- **Create Room** private 4-letter code + 1-click **Copy Invite Link** (`?room=ABCD`)
- **60-second rounds** + **Fever Time** (last 10s me extra Mega Stars)
- **Dash + BONK!** rivals to scatter their stars, Shield & Magnet power-ups
- Desktop (`WASD` / `Arrow Keys` + `Space`/`Click` Dash) aur Mobile touch joystick + Dash button
- Procedural Web Audio SFX (mute toggle included)

## Local Run
```bash
python server.py
```
Phir browser me kholo: `http://localhost:8000`

## GitHub + Render Deploy (2 min)
1. Is `starbump` folder ko ek **new GitHub repository** me upload/push karo.
2. Render dashboard pe jao → **New +** → **Blueprint** (ya **Web Service**) → apna GitHub repo select karo.
3. Agar manually Web Service bana rahe ho:
   - **Runtime:** Python 3
   - **Region:** Singapore
   - **Build Command:** `pip install -r requirements.txt`
   - **Start Command:** `python server.py`
   - **Health Check Path:** `/health`
   - **Plan:** Free
4. Deploy finish hote hi jo `https://...onrender.com` link mile, dosto ko bhej do!
