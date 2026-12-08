import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import child_process from 'child_process';
import dns from 'dns';
import net from 'net';
import zlib from 'zlib';
import { once } from 'events';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { getProtonDbAdviceForGame } from './src/data/protonDbKnowledge';

// Prefer IPv4 first and allow a longer Happy Eyeballs attempt window to prevent
// Node.js/undici AggregateError [ETIMEDOUT] on dual-stack hosts (e.g. codeberg.org)
// when IPv6 routing is slow or unavailable.
try {
  dns.setDefaultResultOrder('ipv4first');
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
    net.setDefaultAutoSelectFamilyAttemptTimeout(1500);
  }
} catch {}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json());

  const isAiDisabled = () => {
    const disabled = process.env.DISABLE_AI || process.env.DISABLE_AI_COPILOT || process.env.NO_AI;
    const enabled = process.env.ENABLE_AI;
    return (disabled === 'true' || disabled === '1' || enabled === 'false' || enabled === '0');
  };

  // App & AI Configuration Endpoint
  app.get('/api/config', (req, res) => {
    res.json({
      aiEnabled: !isAiDisabled(),
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  // Gemini API Endpoint
  app.post('/api/gemini/analyze', async (req, res) => {
    if (isAiDisabled()) {
      return res.status(403).json({
        disabled: true,
        advice: 'AI Copilot is currently disabled by enterprise policy or environment settings.',
        recommendedCommand: '%command%',
      });
    }

    const { gameName, distro, prompt, currentCommand } = req.body;

    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        const gameAdvice = getProtonDbAdviceForGame(gameName, undefined, distro);
        return res.json({
          advice: `For **${gameName}** on **${distro}**:\n\n` +
            gameAdvice.commentsAdvice.map(c => `• ${c.replace(/\*\*/g, '')}`).join('\n'),
          recommendedCommand: gameAdvice.recommendedCommand,
        });
      }

      const ai = new GoogleGenAI({ apiKey });
      const model = 'gemini-3.6-flash';

      const response = await ai.models.generateContent({
        model,
        contents: `You are a Linux gaming and Steam Proton performance expert.
The user is playing "${gameName}" on "${distro}".
Current launch command: "${currentCommand || '%command%'}".
User question: "${prompt}".

CRITICAL GRAPHICS & ENGINE RULES:
- NEVER suggest ray tracing flags (e.g. VKD3D_CONFIG=dxr or VKD3D_CONFIG=dxr11,dxr) or mention ray tracing unless "${gameName}" explicitly features native hardware DirectX 12 DXR Ray Tracing (e.g. Cyberpunk 2077, Metro Exodus Enhanced, Control, Portal with RTX).
- Most games DO NOT have hardware ray tracing (e.g. God of War Ragnarök, Starfield, Baldur's Gate 3, Helldivers 2, Apex Legends, CS2, Fallout 4, Skyrim, GTA V, Monster Hunter: World). DO NOT recommend ray tracing flags for these games.
- For DirectX 11 / DX9 / OpenGL / Vulkan native titles, do NOT recommend VKD3D_CONFIG (Wine uses DXVK instead).
- Only recommend PROTON_ENABLE_NVAPI=1 if the game supports NVIDIA DLSS / Reflex features.

Provide a concise, highly technical answer detailing optimal Proton flags (such as PROTON_USE_NTSYNC, gamemoderun, mangohud, PROTON_ENABLE_NVAPI, RADV_PERFTEST=sam, WINEDLLOVERRIDES) and recommend a final single line command string formatted with %command%. Format your response as JSON with keys: "advice" (string) and "recommendedCommand" (string).`,
      });

      const text = response.text || '';
      try {
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          return res.json(parsed);
        }
      } catch {
        // Ignore json parse error and send raw response
      }

      return res.json({
        advice: text || `Recommended options for ${gameName}: Use PROTON_USE_NTSYNC=1 PROTON_ENABLE_NVAPI=1 gamemoderun %command%`,
        recommendedCommand: `PROTON_ENABLE_NVAPI=1 PROTON_USE_NTSYNC=1 gamemoderun %command%`,
      });
    } catch (err) {
      console.error('Gemini API Error:', err);
      return res.json({
        advice: `For **${gameName}** on **${distro}**:\n\n` +
          `• Enable \`PROTON_USE_NTSYNC=1\` for fast kernel thread sync.\n` +
          `• Enable \`PROTON_ENABLE_NVAPI=1\` for DLSS support.\n` +
          `• Add \`gamemoderun %command%\` for performance mode.`,
        recommendedCommand: `PROTON_ENABLE_NVAPI=1 PROTON_USE_NTSYNC=1 gamemoderun %command%`,
      });
    }
  });

  // ProtonDB Community Comments & Flag Advice Endpoint
  app.post('/api/protondb/insights', async (req, res) => {
    const { gameName, appId, distro } = req.body;

    // Try to fetch official ProtonDB summary tier if appId is provided
    let protonDbTier = 'Gold';
    let protonDbTrending = 'Gold';
    try {
      if (appId) {
        const pdbRes = await fetch(`https://www.protondb.com/api/v1/reports/summaries/${appId}.json`, {
          headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
        });
        if (pdbRes.ok) {
          const pdbData = await pdbRes.json();
          if (pdbData.tier) {
            protonDbTier = pdbData.tier.charAt(0).toUpperCase() + pdbData.tier.slice(1);
          }
          if (pdbData.trendingTier) {
            protonDbTrending = pdbData.trendingTier.charAt(0).toUpperCase() + pdbData.trendingTier.slice(1);
          }
        }
      }
    } catch (e) {
      console.warn('ProtonDB direct summary fetch fallback:', e);
    }

    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (isAiDisabled() || !apiKey) {
        // High quality game-specific ProtonDB advice & heuristics for offline / localhost mode
        const curatedInsight = getProtonDbAdviceForGame(gameName, appId, distro);
        if (protonDbTier && protonDbTier !== 'Unknown') {
          curatedInsight.tier = protonDbTier as any;
        }
        if (protonDbTrending && protonDbTrending !== 'Unknown') {
          curatedInsight.trending = protonDbTrending as any;
        }
        if (appId) {
          curatedInsight.sourceUrl = `https://www.protondb.com/app/${appId}`;
        }
        return res.json(curatedInsight);
      }

      const ai = new GoogleGenAI({ apiKey });
      const model = 'gemini-3.6-flash';

      let response;
      try {
        response = await ai.models.generateContent({
          model,
          contents: `You are an expert Linux gaming community analyst.
We are examining ProtonDB (https://www.protondb.com${appId ? `/app/${appId}` : ''}) community reports and user comments for "${gameName}" (Steam App ID: ${appId || 'N/A'}) running on Linux / Steam Deck (${distro}).

Search ProtonDB community reports and Linux gamer comments for "${gameName}".
Identify specific launch flags, environment variables, or wrappers tested by users in their comments (such as PROTON_USE_NTSYNC, PROTON_NO_ESYNC, PROTON_ENABLE_NVAPI, RADV_PERFTEST=sam, WINEDLLOVERRIDES, gamemoderun, mangohud, gamescope, etc.).

CRITICAL GRAPHICS & ENGINE RULES:
- ONLY recommend ray tracing flags (e.g. VKD3D_CONFIG=dxr or VKD3D_CONFIG=dxr11,dxr) or mention ray tracing if "${gameName}" explicitly features native hardware DirectX 12 DXR Ray Tracing (e.g. Cyberpunk 2077, Metro Exodus Enhanced, Control, Portal with RTX).
- NEVER recommend ray tracing or VKD3D_CONFIG DXR flags for games that do not support hardware ray tracing (such as Baldur's Gate 3, God of War Ragnarök, Starfield, Apex Legends, CS2, Fallout 4, Skyrim, Helldivers 2, Monster Hunter: World, GTA V, etc.).
- For DirectX 11 / DX9 / OpenGL / Vulkan native titles, do NOT recommend VKD3D_CONFIG (Wine uses DXVK instead).
- Only recommend PROTON_ENABLE_NVAPI=1 if the game supports NVIDIA DLSS / Reflex features.

Return a JSON object with:
- "tier": Estimated ProtonDB Tier string (e.g. "Platinum", "Gold", "Silver", "Bronze", or "${protonDbTier}").
- "trending": Recent trending tier (e.g. "Platinum" or "${protonDbTrending}").
- "summary": A 2-sentence summary of overall ProtonDB community feedback and stability reports for this title.
- "suggestions": An array of 3 to 5 objects representing modular launch flag recommendations, each having:
  - "title": Short title (e.g. "Kernel Synchronization")
  - "description": Explanation of the fix
  - "flag": The exact env var or wrapper string (e.g. "PROTON_USE_NTSYNC=1")
- "commentsAdvice": An array of 3 to 5 markdown formatted strings summarizing specific advice, fixes, and launch flags.
- "recommendedCommand": A single optimized launch command string combining the consensus flags reported by users (must end with %command%).
- "sourceUrl": The ProtonDB URL ("https://www.protondb.com/app/${appId || ''}").

Return ONLY valid JSON without markdown fences if possible.`,
          config: {
            tools: [{ googleSearch: {} }],
          },
        });
      } catch (searchErr) {
        try {
          // Retry without search grounding tools if search API or quota fails
          response = await ai.models.generateContent({
            model,
            contents: `You are an expert Linux gaming community analyst.
Analyze ProtonDB community reports and recommended launch options for "${gameName}" on Linux (${distro}).
Identify specific launch flags, environment variables, or wrappers (such as PROTON_USE_NTSYNC, PROTON_ENABLE_NVAPI, RADV_PERFTEST=sam, gamemoderun, mangohud, gamescope).

CRITICAL GRAPHICS & ENGINE RULES:
- ONLY recommend ray tracing flags (e.g. VKD3D_CONFIG=dxr or VKD3D_CONFIG=dxr11,dxr) if "${gameName}" natively features hardware DirectX 12 Ray Tracing.
- NEVER suggest ray tracing flags for games without ray tracing (e.g. Baldur's Gate 3, God of War Ragnarök, Starfield, Apex Legends, CS2, Fallout 4, Skyrim, Helldivers 2, Monster Hunter: World, GTA V).
- For DX11 titles, do NOT recommend VKD3D_CONFIG.

Return a JSON object with:
- "tier": "${protonDbTier}"
- "trending": "${protonDbTrending}"
- "summary": A 2-sentence summary of overall Linux compatibility and optimal launch configuration for this game.
- "commentsAdvice": An array of 3 to 5 markdown formatted strings detailing recommended launch flags and performance tweaks.
- "recommendedCommand": A single optimized launch command string ending with %command%.
- "sourceUrl": "${appId ? `https://www.protondb.com/app/${appId}` : 'https://www.protondb.com'}"

Return ONLY valid JSON.`,
          });
        } catch {
          // If both AI requests fail (e.g. quota limit reached), fall through to default fallback response
          response = null;
        }
      }

      const text = response ? (response.text || '') : '';
      if (text) {
        try {
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (!parsed.tier || parsed.tier === 'Unknown') parsed.tier = protonDbTier;
            if (!parsed.sourceUrl && appId) parsed.sourceUrl = `https://www.protondb.com/app/${appId}`;
            return res.json(parsed);
          }
        } catch {
          // Fallback if JSON parsing fails
        }
      }

      const fallbackInsight = getProtonDbAdviceForGame(gameName, appId, distro);
      if (protonDbTier && protonDbTier !== 'Unknown') fallbackInsight.tier = protonDbTier as any;
      if (protonDbTrending && protonDbTrending !== 'Unknown') fallbackInsight.trending = protonDbTrending as any;
      if (appId) fallbackInsight.sourceUrl = `https://www.protondb.com/app/${appId}`;
      return res.json(fallbackInsight);
    } catch (err) {
      console.warn('ProtonDB Insights Fallback:', err);
      const fallbackInsight = getProtonDbAdviceForGame(gameName, appId, distro);
      if (protonDbTier && protonDbTier !== 'Unknown') fallbackInsight.tier = protonDbTier as any;
      if (protonDbTrending && protonDbTrending !== 'Unknown') fallbackInsight.trending = protonDbTrending as any;
      if (appId) fallbackInsight.sourceUrl = `https://www.protondb.com/app/${appId}`;
      return res.json(fallbackInsight);
    }
  });

  // Steam Local Auto-Scanner Endpoint
  app.get('/api/steam/scan-local', (req, res) => {
    try {
      const homeDir = os.homedir();
      const detectedGamesMap = new Map<string, { 
        appId: number; 
        name: string; 
        currentLaunchOptions: string; 
        sourcePath: string; 
        installDate?: number;
        installDirName?: string;
        installedPath?: string;
        executablePath?: string;
      }>();

      const possiblePaths = [
        path.join(homeDir, '.local/share/Steam'),
        path.join(homeDir, '.steam/steam'),
        path.join(homeDir, '.steam/root'),
        path.join(homeDir, '.var/app/com.valvesoftware.Steam/.local/share/Steam'),
        '/home/deck/.local/share/Steam',
        'C:\\Program Files (x86)\\Steam',
        'C:\\Program Files\\Steam',
        path.join(homeDir, 'Library/Application Support/Steam'),
      ];

      const steamAppsFolders: string[] = [];

      for (const basePath of possiblePaths) {
        if (fs.existsSync(basePath)) {
          const steamApps = path.join(basePath, 'steamapps');
          if (fs.existsSync(steamApps) && !steamAppsFolders.includes(steamApps)) {
            steamAppsFolders.push(steamApps);
          }

          const libraryFoldersVdf = path.join(steamApps, 'libraryfolders.vdf');
          if (fs.existsSync(libraryFoldersVdf)) {
            try {
              const content = fs.readFileSync(libraryFoldersVdf, 'utf-8');
              const pathMatches = content.match(/"path"\s*"([^"]+)"/gi);
              if (pathMatches) {
                for (const pm of pathMatches) {
                  const cleanPath = pm.replace(/"path"\s*"/i, '').replace(/"$/, '').replace(/\\\\/g, '/');
                  const extraApps = path.join(cleanPath, 'steamapps');
                  if (fs.existsSync(extraApps) && !steamAppsFolders.includes(extraApps)) {
                    steamAppsFolders.push(extraApps);
                  }
                }
              }
            } catch (e) {
              console.warn('Error reading libraryfolders.vdf:', e);
            }
          }
        }
      }

      for (const appsDir of steamAppsFolders) {
        try {
          const files = fs.readdirSync(appsDir);
          for (const file of files) {
            if (file.startsWith('appmanifest_') && file.endsWith('.acf')) {
              try {
                const filePath = path.join(appsDir, file);
                const acfText = fs.readFileSync(filePath, 'utf-8');
                const appIdMatch = acfText.match(/"appid"\s*"(\d+)"/i);
                const nameMatch = acfText.match(/"name"\s*"([^"]*)"/i);
                const lastUpdatedMatch = acfText.match(/"LastUpdated"\s*"(\d+)"/i) || acfText.match(/"installdate"\s*"(\d+)"/i);

                if (appIdMatch && nameMatch) {
                  const appId = appIdMatch[1];
                  const name = nameMatch[1];
                  const lowerName = (name || '').toLowerCase();
                  const isRuntime = 
                    lowerName.includes('steam linux runtime') ||
                    lowerName.includes('linux runtime') ||
                    lowerName.includes('steamworks') ||
                    lowerName.includes('common redistributables') ||
                    lowerName.includes('proton') ||
                    lowerName.includes('battleye runtime') ||
                    lowerName.includes('easyanticheat') ||
                    lowerName.includes('steamvr') ||
                    lowerName.includes('steam controller');

                  let installDate = lastUpdatedMatch ? parseInt(lastUpdatedMatch[1], 10) * 1000 : 0;
                  if (!installDate) {
                    try {
                      const stats = fs.statSync(filePath);
                      installDate = Math.round(stats.mtimeMs || stats.ctimeMs || 0);
                    } catch {
                      installDate = 0;
                    }
                  }

                  const installdirMatch = acfText.match(/"installdir"\s*"([^"]*)"/i);
                  const installDirName = installdirMatch ? installdirMatch[1] : name;
                  const commonGamePath = path.join(appsDir, 'common', installDirName);

                  let discoveredExePath = '';
                  if (fs.existsSync(commonGamePath)) {
                    try {
                      // Fast scan common game directory for executable files (.exe or Linux binary)
                      const scanExes = (dir: string, depth = 0): string | null => {
                        if (depth > 3) return null;
                        const entries = fs.readdirSync(dir, { withFileTypes: true });
                        const files = entries.filter((e) => e.isFile());
                        const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'CrashReport' && e.name !== 'DirectX' && e.name !== '_CommonRedist');
                        
                        // Check for prominent .exe files
                        const exeFiles = files.filter((f) => f.name.endsWith('.exe') && !f.name.toLowerCase().includes('crash') && !f.name.toLowerCase().includes('unins') && !f.name.toLowerCase().includes('unitycrash'));
                        if (exeFiles.length > 0) {
                          // Prefer matching game name or shipping binaries
                          const bestExe = exeFiles.find((f) => f.name.toLowerCase().includes('shipping') || f.name.toLowerCase().includes('win64') || f.name.toLowerCase().includes(installDirName.toLowerCase().replace(/[^a-z0-9]/g, ''))) || exeFiles[0];
                          return path.relative(commonGamePath, path.join(dir, bestExe.name)).replace(/\\/g, '/');
                        }

                        for (const sub of dirs) {
                          const res = scanExes(path.join(dir, sub.name), depth + 1);
                          if (res) return res;
                        }
                        return null;
                      };

                      discoveredExePath = scanExes(commonGamePath) || '';
                    } catch {}
                  }

                  if (name && !isRuntime) {
                    detectedGamesMap.set(appId, {
                      appId: parseInt(appId, 10),
                      name,
                      currentLaunchOptions: '',
                      sourcePath: filePath,
                      installDate,
                      installDirName,
                      installedPath: commonGamePath,
                      executablePath: discoveredExePath,
                    });
                  }
                }
              } catch (err) {
                console.warn(`Error reading ${file}:`, err);
              }
            }
          }
        } catch (err) {
          console.warn(`Error scanning directory ${appsDir}:`, err);
        }
      }

      // Extract Proton tool mappings from config/config.vdf & localconfig.vdf
      const protonToolMap = new Map<string, string>();

      function formatRunnerName(toolName: string): string {
        if (!toolName) return 'Proton Experimental';
        const lower = toolName.toLowerCase().trim();
        if (lower === 'proton_experimental' || lower === 'proton-experimental' || lower === 'experimental') return 'Proton Experimental';
        if (lower === 'proton_hotfix' || lower === 'proton-hotfix' || lower === 'hotfix') return 'Proton Hotfix';
        if (lower === 'proton_bleeding_edge') return 'Proton Bleeding Edge';
        if (lower.startsWith('proton_9') || lower === 'proton-9' || lower === 'proton_9_0') return 'Proton 9.0';
        if (lower.startsWith('proton_8') || lower === 'proton-8' || lower === 'proton_8_0') return 'Proton 8.0';
        if (lower.startsWith('proton_7') || lower === 'proton-7' || lower === 'proton_7_0') return 'Proton 7.0';
        if (lower.startsWith('proton_6') || lower === 'proton-6') return 'Proton 6.3-8';
        if (lower.startsWith('proton_5') || lower === 'proton-5') return 'Proton 5.13-9';
        if (lower.includes('battleye')) return 'Proton BattEye Runtime';
        if (lower.includes('easyanticheat') || lower.includes('eac')) return 'Proton EAC Runtime';
        if (toolName.startsWith('GE-Proton') || toolName.startsWith('ge-proton')) return toolName;
        if (toolName.startsWith('proton_')) return toolName.replace('proton_', 'Proton ').replace(/_/g, ' ');
        return toolName;
      }

      function extractCompatToolMappings(vdfText: string) {
        if (!vdfText) return;
        const entryRegex = /"(\d+)"\s*\{[^}]*?"name"\s*"([^"]+)"/gi;
        let match;
        while ((match = entryRegex.exec(vdfText)) !== null) {
          const appId = match[1];
          const toolName = match[2];
          protonToolMap.set(appId, formatRunnerName(toolName));
        }
      }

      for (const basePath of possiblePaths) {
        const configVdf = path.join(basePath, 'config/config.vdf');
        if (fs.existsSync(configVdf)) {
          try {
            extractCompatToolMappings(fs.readFileSync(configVdf, 'utf-8'));
          } catch {}
        }

        const userDataDir = path.join(basePath, 'userdata');
        if (fs.existsSync(userDataDir)) {
          try {
            const userFolders = fs.readdirSync(userDataDir);
            for (const userFolder of userFolders) {
              const localConfig = path.join(userDataDir, userFolder, 'config/localconfig.vdf');
              if (fs.existsSync(localConfig)) {
                try {
                  const vdfText = fs.readFileSync(localConfig, 'utf-8');
                  extractCompatToolMappings(vdfText);
                  const appIdRegex = /"(\d+)"\s*\{([^}]*)\}/g;
                  let match;
                  while ((match = appIdRegex.exec(vdfText)) !== null) {
                    const appId = match[1];
                    const appBody = match[2];
                    const launchOptsMatch = appBody.match(/"LaunchOptions"\s*"([^"]*)"/i);
                    if (launchOptsMatch && detectedGamesMap.has(appId)) {
                      const existing = detectedGamesMap.get(appId)!;
                      existing.currentLaunchOptions = launchOptsMatch[1];
                    }
                  }
                } catch (err) {
                  console.warn(`Error parsing localconfig.vdf at ${localConfig}:`, err);
                }
              }
            }
          } catch (err) {
            console.warn('Error scanning userdata:', err);
          }
        }
      }

      const globalDefaultProton = protonToolMap.get('0') || 'Proton Experimental';

      const detectedGames = Array.from(detectedGamesMap.values())
        .map((g) => ({
          ...g,
          protonVersion: protonToolMap.get(String(g.appId)) || globalDefaultProton,
          bannerUrl: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${g.appId}/header.jpg`,
          bannerHeroUrl: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${g.appId}/library_hero.jpg`,
        }))
        .sort((a, b) => (b.installDate || 0) - (a.installDate || 0));

      return res.json({
        status: 'ok',
        steamPathFound: steamAppsFolders.length > 0,
        steamAppsFolders,
        count: detectedGames.length,
        detectedGames,
      });
    } catch (err) {
      console.error('Steam scan error:', err);
      return res.status(500).json({ error: 'Failed scanning local Steam library' });
    }
  });

  // SteamGridDB Grids API Endpoint
  app.get('/api/steamgriddb/grids/:appId', async (req, res) => {
    const { appId } = req.params;
    const apiKey = (req.query.apiKey as string) || process.env.STEAMGRIDDB_API_KEY;

    const officialSteamGrids = [
      {
        id: 'steam_capsule',
        url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_616x353.jpg`,
        thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_616x353.jpg`,
        label: 'Steam Official Capsule Art (Store Cover)',
        author: 'Official Steam CDN',
        isOfficial: true,
      },
      {
        id: 'steam_library_600x900',
        url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`,
        thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`,
        label: 'Steam Official Library Grid (Vertical 2:3)',
        author: 'Official Steam CDN',
        isOfficial: true,
      },
      {
        id: 'steam_header',
        url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
        thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
        label: 'Steam Official Header (Wide)',
        author: 'Official Steam CDN',
        isOfficial: true,
      },
    ];

    if (apiKey) {
      try {
        const gameRes = await fetch(`https://www.steamgriddb.com/api/v2/games/steam/${appId}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        const gameData = await gameRes.json();

        if (gameData.success && gameData.data?.id) {
          const gameId = gameData.data.id;
          const gridsRes = await fetch(`https://www.steamgriddb.com/api/v2/grids/game/${gameId}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          const gridsData = await gridsRes.json();

          if (gridsData.success && Array.isArray(gridsData.data)) {
            const sgdbGrids = gridsData.data.slice(0, 10).map((g: any) => ({
              id: String(g.id),
              url: g.url,
              thumb: g.thumb || g.url,
              score: g.score,
              author: g.author?.name || 'SteamGridDB Creator',
              style: g.style,
              label: `SteamGridDB Grid (${g.width}x${g.height} - Score: ${g.score || 0})`,
              isOfficial: false,
            }));

            return res.json({
              success: true,
              source: 'steamgriddb',
              grids: [...officialSteamGrids, ...sgdbGrids],
            });
          }
        }
      } catch (err) {
        console.error('SteamGridDB API call failed:', err);
      }
    }

    // Default Fallback: Steam CDN official capsule art and grids
    return res.json({
      success: true,
      source: 'steam_cdn',
      grids: officialSteamGrids,
      steamGridDbUrl: `https://www.steamgriddb.com/search/grids?term=${appId}`,
    });
  });

  // Steam Official Store App Details Endpoint (release date, developer, etc.)
  app.get('/api/steam/app-details/:appId', async (req, res) => {
    const { appId } = req.params;
    try {
      const response = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us&l=en`, {
        headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
      });
      if (response.ok) {
        const json = await response.json();
        if (json && json[appId] && json[appId].success && json[appId].data) {
          const data = json[appId].data;
          let releaseDate = data.release_date?.date || undefined;
          if (releaseDate) {
            const parsed = new Date(releaseDate);
            if (!isNaN(parsed.getTime())) {
              releaseDate = parsed.toISOString().split('T')[0];
            }
          }
          return res.json({
            success: true,
            appId: parseInt(appId, 10),
            name: data.name,
            releaseDate,
            rawReleaseDate: data.release_date?.date,
            developer: Array.isArray(data.developers) ? data.developers.join(', ') : undefined,
            publisher: Array.isArray(data.publishers) ? data.publishers.join(', ') : undefined,
            shortDescription: data.short_description,
          });
        }
      }
      return res.json({ success: false, appId: parseInt(appId, 10) });
    } catch (err) {
      console.warn(`Steam app-details fetch failed for ${appId}:`, err);
      return res.json({ success: false, appId: parseInt(appId, 10) });
    }
  });

  // Batch fetch Steam Store release dates and info for multiple games
  app.post('/api/steam/batch-app-details', async (req, res) => {
    const { appIds } = req.body;
    if (!Array.isArray(appIds)) {
      return res.status(400).json({ error: 'appIds array required' });
    }

    const results: Record<number, { releaseDate?: string; developer?: string; name?: string }> = {};
    const targets = appIds.slice(0, 30);

    await Promise.all(
      targets.map(async (id) => {
        try {
          const response = await fetch(`https://store.steampowered.com/api/appdetails?appids=${id}&cc=us&l=en`, {
            headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
          });
          if (response.ok) {
            const json = await response.json();
            const key = String(id);
            if (json && json[key] && json[key].success && json[key].data) {
              const data = json[key].data;
              let releaseDate = data.release_date?.date || undefined;
              if (releaseDate) {
                const parsed = new Date(releaseDate);
                if (!isNaN(parsed.getTime())) {
                  releaseDate = parsed.toISOString().split('T')[0];
                }
              }
              results[id] = {
                releaseDate,
                developer: Array.isArray(data.developers) ? data.developers.join(', ') : undefined,
                name: data.name,
              };
            }
          }
        } catch {
          // Ignore individual fetch failure
        }
      })
    );

    return res.json({ success: true, details: results });
  });

  function findMatchingBraceIndex(text: string, openBraceIndex: number): number {
    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = openBraceIndex; i < text.length; i++) {
      const char = text[i];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (char === '\\') {
        escapeNext = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (char === '{') {
          depth++;
        } else if (char === '}') {
          depth--;
          if (depth === 0) return i;
        }
      }
    }
    return -1;
  }

  // Helper to patch LaunchOptions inside localconfig.vdf text
  function updateLaunchOptionsInVdf(vdfText: string, appIdStr: string, newLaunchOptions: string): string {
    const appId = String(appIdStr);
    const escapedOpts = newLaunchOptions.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const appIdQuoted = `"${appId}"`;

    let searchPos = 0;
    let appFoundIndex = -1;

    while (true) {
      const idx = vdfText.indexOf(appIdQuoted, searchPos);
      if (idx === -1) break;

      const afterApp = vdfText.slice(idx + appIdQuoted.length);
      const braceMatch = afterApp.match(/^\s*\{/);
      if (braceMatch) {
        appFoundIndex = idx;
        break;
      }
      searchPos = idx + appIdQuoted.length;
    }

    if (appFoundIndex !== -1) {
      const openBraceIdx = vdfText.indexOf('{', appFoundIndex);
      if (openBraceIdx !== -1) {
        const closeBraceIdx = findMatchingBraceIndex(vdfText, openBraceIdx);
        if (closeBraceIdx !== -1) {
          const appBody = vdfText.slice(openBraceIdx + 1, closeBraceIdx);
          const launchOptsRegex = /("LaunchOptions"\s*")[^"]*(")/i;
          if (launchOptsRegex.test(appBody)) {
            const updatedBody = appBody.replace(launchOptsRegex, `$1${escapedOpts}$2`);
            return vdfText.slice(0, openBraceIdx + 1) + updatedBody + vdfText.slice(closeBraceIdx);
          } else {
            const insertContent = `\n\t\t\t\t\t"LaunchOptions"\t\t"${escapedOpts}"`;
            return vdfText.slice(0, openBraceIdx + 1) + insertContent + vdfText.slice(openBraceIdx + 1);
          }
        }
      }
    }

    const appsIdx = vdfText.search(/"apps"\s*\{/i);
    if (appsIdx !== -1) {
      const openBraceIdx = vdfText.indexOf('{', appsIdx);
      if (openBraceIdx !== -1) {
        const newAppBlock = `\n\t\t\t\t"${appId}"\n\t\t\t\t{\n\t\t\t\t\t"LaunchOptions"\t\t"${escapedOpts}"\n\t\t\t\t}`;
        return vdfText.slice(0, openBraceIdx + 1) + newAppBlock + vdfText.slice(openBraceIdx + 1);
      }
    }

    const lastBraceIdx = vdfText.lastIndexOf('}');
    if (lastBraceIdx !== -1) {
      const appBlockStr = `\n\t"apps"\n\t{\n\t\t"${appId}"\n\t\t{\n\t\t\t"LaunchOptions"\t\t"${escapedOpts}"\n\t\t}\n\t}\n`;
      return vdfText.slice(0, lastBraceIdx) + appBlockStr + vdfText.slice(lastBraceIdx);
    }

    return vdfText;
  }

  // Steam Direct URI / System Launch Endpoint (Dispatches steam://rungameid/<appId> or steam command on Linux/macOS/Windows)
  app.post('/api/steam/launch-game', (req, res) => {
    try {
      const { appId, gameName } = req.body;
      if (!appId) {
        return res.status(400).json({ success: false, error: 'AppId is required to launch game' });
      }

      const steamUri = `steam://rungameid/${appId}`;
      const isLinux = os.platform() === 'linux';
      const isMac = os.platform() === 'darwin';
      const isWindows = os.platform() === 'win32';

      let dispatchedCommand = '';
      let executionMethod = 'browser_uri';

      // Helper to safely spawn detached processes without unhandled ENOENT error event crashes
      const safeSpawnDetached = (cmd: string, args: string[]) => {
        try {
          const child = child_process.spawn(cmd, args, {
            detached: true,
            stdio: 'ignore',
          });
          child.on('error', (err) => {
            console.warn(`[SteamLauncher] Safe spawn notice for "${cmd}": ${err.message}`);
          });
          child.unref();
          return true;
        } catch (err: any) {
          console.warn(`[SteamLauncher] Spawn exception for "${cmd}":`, err?.message);
          return false;
        }
      };

      // On server host (if running locally on user's machine / Steam Deck):
      if (isLinux) {
        const isFlatpakSteam = fs.existsSync(path.join(os.homedir(), '.var/app/com.valvesoftware.Steam'));
        if (isFlatpakSteam) {
          dispatchedCommand = `flatpak run com.valvesoftware.Steam "${steamUri}"`;
          safeSpawnDetached('flatpak', ['run', 'com.valvesoftware.Steam', steamUri]);
          executionMethod = 'flatpak_steam';
        } else {
          dispatchedCommand = `steam "${steamUri}"`;
          safeSpawnDetached('steam', [steamUri]);
          executionMethod = 'native_steam';
        }
      } else if (isMac) {
        dispatchedCommand = `open "${steamUri}"`;
        safeSpawnDetached('open', [steamUri]);
        executionMethod = 'mac_open';
      } else if (isWindows) {
        dispatchedCommand = `start ${steamUri}`;
        safeSpawnDetached('cmd.exe', ['/c', 'start', steamUri]);
        executionMethod = 'win_start';
      }

      return res.json({
        success: true,
        appId: Number(appId),
        gameName: gameName || `App ${appId}`,
        steamUri,
        dispatchedCommand,
        executionMethod,
        message: `Dispatched launch command for ${gameName || `App ${appId}`} via ${steamUri}`,
      });
    } catch (err: any) {
      console.error('Launch game error:', err);
      return res.status(500).json({
        success: false,
        error: err.message || 'Failed to dispatch launch command',
        steamUri: `steam://rungameid/${req.body?.appId}`,
      });
    }
  });

  // Helper to gather all plausible Steam userdata directories across Native, Flatpak, Snap, SteamOS, Windows, macOS
  function getSteamUserDataPaths(): string[] {
    const homeDir = os.homedir();
    const candidatePaths = [
      path.join(homeDir, '.local/share/Steam'),
      path.join(homeDir, '.steam/steam'),
      path.join(homeDir, '.steam/root'),
      path.join(homeDir, '.steam/debian-installation'),
      path.join(homeDir, '.var/app/com.valvesoftware.Steam/.local/share/Steam'),
      path.join(homeDir, '.var/app/com.valvesoftware.Steam/data/Steam'),
      path.join(homeDir, 'snap/steam/common/.local/share/Steam'),
      path.join(homeDir, 'snap/steam/common/.steam/steam'),
      '/home/deck/.local/share/Steam',
      '/home/deck/.steam/steam',
      '/home/deck/.var/app/com.valvesoftware.Steam/.local/share/Steam',
      'C:\\Program Files (x86)\\Steam',
      'C:\\Program Files\\Steam',
      'D:\\Steam',
      'E:\\Steam',
      path.join(homeDir, 'Library/Application Support/Steam'),
    ];

    // Also check other user homes if accessible in Linux
    if (os.platform() === 'linux') {
      try {
        if (fs.existsSync('/home')) {
          const users = fs.readdirSync('/home');
          for (const u of users) {
            const userSteam = `/home/${u}/.local/share/Steam`;
            if (!candidatePaths.includes(userSteam)) candidatePaths.push(userSteam);
            const userFlatpak = `/home/${u}/.var/app/com.valvesoftware.Steam/.local/share/Steam`;
            if (!candidatePaths.includes(userFlatpak)) candidatePaths.push(userFlatpak);
          }
        }
      } catch {}
    }

    return candidatePaths;
  }

  // Steam Write Launch Options Endpoint (directly writes to localconfig.vdf on host)
  app.post('/api/steam/write-launch-options', (req, res) => {
    try {
      const { appId, launchOptions, updates, customPath } = req.body;

      const itemsToUpdate: Array<{ appId: string; launchOptions: string }> = [];
      if (updates && Array.isArray(updates)) {
        itemsToUpdate.push(...updates.map((u: any) => ({ appId: String(u.appId), launchOptions: u.launchOptions })));
      } else if (appId !== undefined) {
        itemsToUpdate.push({ appId: String(appId), launchOptions: launchOptions || '' });
      }

      if (itemsToUpdate.length === 0) {
        return res.status(400).json({ error: 'No appId or launch options provided' });
      }

      const possiblePaths = getSteamUserDataPaths();
      if (customPath && typeof customPath === 'string' && customPath.trim()) {
        possiblePaths.unshift(customPath.trim());
      }

      const updatedFiles: string[] = [];
      const backupFiles: string[] = [];

      for (const basePath of possiblePaths) {
        // If the path directly points to localconfig.vdf
        if (basePath.endsWith('localconfig.vdf') && fs.existsSync(basePath)) {
          try {
            let vdfContent = fs.readFileSync(basePath, 'utf-8');
            const backupPath = `${basePath}.bak`;
            fs.writeFileSync(backupPath, vdfContent, 'utf-8');
            backupFiles.push(backupPath);

            for (const item of itemsToUpdate) {
              vdfContent = updateLaunchOptionsInVdf(vdfContent, item.appId, item.launchOptions);
            }
            fs.writeFileSync(basePath, vdfContent, 'utf-8');
            updatedFiles.push(basePath);
          } catch (err) {
            console.warn(`Error writing to custom localconfig.vdf at ${basePath}:`, err);
          }
          continue;
        }

        const userDataDir = basePath.endsWith('userdata') ? basePath : path.join(basePath, 'userdata');
        if (fs.existsSync(userDataDir)) {
          try {
            const userFolders = fs.readdirSync(userDataDir);
            for (const userFolder of userFolders) {
              const localConfigPath = path.join(userDataDir, userFolder, 'config/localconfig.vdf');
              if (fs.existsSync(localConfigPath)) {
                let vdfContent = fs.readFileSync(localConfigPath, 'utf-8');

                // Create backup
                const backupPath = path.join(userDataDir, userFolder, 'config/localconfig.vdf.bak');
                fs.writeFileSync(backupPath, vdfContent, 'utf-8');
                backupFiles.push(backupPath);

                // Update each item
                for (const item of itemsToUpdate) {
                  vdfContent = updateLaunchOptionsInVdf(vdfContent, item.appId, item.launchOptions);
                }

                // Write back to localconfig.vdf
                fs.writeFileSync(localConfigPath, vdfContent, 'utf-8');
                updatedFiles.push(localConfigPath);
              }
            }
          } catch (err) {
            console.warn(`Error writing to localconfig.vdf in ${userDataDir}:`, err);
          }
        }
      }

      if (updatedFiles.length === 0) {
        return res.json({
          success: false,
          message: 'No local Steam localconfig.vdf file was found on standard system paths. If running in a browser, you can sync via the browser File System dialog or export/download the updated .vdf file directly.',
          updatedFiles: [],
          backupFiles: [],
        });
      }

      return res.json({
        success: true,
        message: `Successfully wrote launch options directly to ${updatedFiles.length} Steam configuration file(s)!`,
        updatedFiles,
        backupFiles,
        instructions: 'Please restart Steam (or close Steam before applying) so Valve reads the updated localconfig.vdf file.',
      });
    } catch (err) {
      console.error('Write launch options error:', err);
      return res.status(500).json({ error: 'Failed writing changes to Steam localconfig.vdf' });
    }
  });

  // Steam Read Launch Options Endpoint (directly reads settings from localconfig.vdf on host)
  app.get('/api/steam/read-launch-options', (req, res) => {
    try {
      const requestedAppId = req.query.appId ? String(req.query.appId) : null;
      const customPath = typeof req.query.customPath === 'string' ? req.query.customPath.trim() : null;

      const possiblePaths = getSteamUserDataPaths();
      if (customPath) {
        possiblePaths.unshift(customPath);
      }

      const launchOptionsMap: Record<string, string> = {};
      const readFiles: string[] = [];

      for (const basePath of possiblePaths) {
        if (basePath.endsWith('localconfig.vdf') && fs.existsSync(basePath)) {
          try {
            const vdfText = fs.readFileSync(basePath, 'utf-8');
            readFiles.push(basePath);

            const appIdRegex = /"(\d+)"\s*\{([^}]*)\}/g;
            let match;
            while ((match = appIdRegex.exec(vdfText)) !== null) {
              const appId = match[1];
              const appBody = match[2];
              if (!requestedAppId || requestedAppId === appId) {
                const launchOptsMatch = appBody.match(/"LaunchOptions"\s*"([^"]*)"/i);
                if (launchOptsMatch) {
                  launchOptionsMap[appId] = launchOptsMatch[1];
                }
              }
            }
          } catch (err) {
            console.warn(`Error reading custom localconfig.vdf at ${basePath}:`, err);
          }
          continue;
        }

        const userDataDir = basePath.endsWith('userdata') ? basePath : path.join(basePath, 'userdata');
        if (fs.existsSync(userDataDir)) {
          try {
            const userFolders = fs.readdirSync(userDataDir);
            for (const userFolder of userFolders) {
              const localConfigPath = path.join(userDataDir, userFolder, 'config/localconfig.vdf');
              if (fs.existsSync(localConfigPath)) {
                try {
                  const vdfText = fs.readFileSync(localConfigPath, 'utf-8');
                  readFiles.push(localConfigPath);

                  const appIdRegex = /"(\d+)"\s*\{([^}]*)\}/g;
                  let match;
                  while ((match = appIdRegex.exec(vdfText)) !== null) {
                    const appId = match[1];
                    const appBody = match[2];
                    if (!requestedAppId || requestedAppId === appId) {
                      const launchOptsMatch = appBody.match(/"LaunchOptions"\s*"([^"]*)"/i);
                      if (launchOptsMatch) {
                        launchOptionsMap[appId] = launchOptsMatch[1];
                      }
                    }
                  }
                } catch (err) {
                  console.warn(`Error reading ${localConfigPath}:`, err);
                }
              }
            }
          } catch (err) {
            console.warn(`Error scanning userdata at ${userDataDir}:`, err);
          }
        }
      }

      if (readFiles.length === 0) {
        return res.json({
          success: false,
          message: 'No Steam localconfig.vdf file found on standard system paths.',
          count: 0,
          launchOptionsMap: {},
          readFiles: [],
        });
      }

      return res.json({
        success: true,
        count: Object.keys(launchOptionsMap).length,
        launchOptionsMap,
        readFiles,
      });
    } catch (err) {
      console.error('Read launch options error:', err);
      return res.status(500).json({ error: 'Failed reading settings from Steam localconfig.vdf' });
    }
  });

  // ==========================================
  // CUSTOM PROTON RUNNERS MANAGER ENDPOINTS
  // (Proton GE, Proton CachyOS, Proton EM, Proton DW)
  // ==========================================

  // Helper to format byte counts human-readably (KB, MB, GB)
  function formatBytesReadable(bytes: number): string {
    if (!bytes || bytes <= 0) return 'Unknown size';
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    const mb = bytes / (1024 * 1024);
    if (mb >= 1000) {
      return `${(mb / 1024).toFixed(2)} GB`;
    }
    return `${mb.toFixed(1)} MB`;
  }

  // Recursive directory size calculation helper
  function getDirectorySizeBytes(dirPath: string, maxDepth = 3, currentDepth = 0): number {
    if (currentDepth > maxDepth) return 0;
    let total = 0;
    try {
      const items = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const item of items) {
        const full = path.join(dirPath, item.name);
        if (item.isDirectory()) {
          total += getDirectorySizeBytes(full, maxDepth, currentDepth + 1);
        } else if (item.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {}
        }
      }
    } catch {}
    return total;
  }

  // Known Proton runner repositories on GitHub / Codeberg
  const RUNNER_REPOS: Record<string, {
    name: string;
    repo: string;
    providerType?: 'github' | 'codeberg';
    fallbackRepo?: string;
    fallbackProviderType?: 'github' | 'codeberg';
    desc: string;
    icon: string;
  }> = {
    ge: {
      name: 'GE-Proton (Proton GE)',
      repo: 'GloriousEggroll/proton-ge-custom',
      providerType: 'github',
      desc: 'GloriousEggroll build with media codecs (MF/WMA), bleeding-edge Wine patches, and game fixes.',
      icon: '🔥',
    },
    cachyos: {
      name: 'Proton-CachyOS',
      repo: 'CachyOS/proton-cachyos',
      providerType: 'github',
      desc: 'CachyOS optimized Proton with x86-64-v3/v4 compiler tweaks, LTO, and kernel sync patches.',
      icon: '⚡',
    },
    rtsp: {
      name: 'Proton-RTSP (Livestream GStreamer Runner)',
      repo: 'SpookySkeletons/proton-rtsp',
      providerType: 'github',
      desc: 'SpookySkeletons build with GStreamer RTSP/RTP/HLS video streaming pipeline for VRChat & AVPro media players.',
      icon: '📹',
    },
    luxtorpeda: {
      name: 'Luxtorpeda',
      repo: 'luxtorpeda/luxtorpeda',
      providerType: 'codeberg',
      fallbackRepo: 'luxtorpeda-dev/luxtorpeda',
      fallbackProviderType: 'github',
      desc: 'Steam compatibility tool that enables running native Linux game engines for Windows/DOS games on Steam.',
      icon: '🚀',
    },
    boxtron: {
      name: 'Boxtron',
      repo: 'dreamer/boxtron',
      providerType: 'github',
      desc: 'Steam compatibility tool to run DOS games natively using Linux DOSBox or DOSBox-Staging.',
      icon: '📦',
    },
    roberta: {
      name: 'Roberta',
      repo: 'dreamer/roberta',
      providerType: 'github',
      desc: 'Steam compatibility tool to run adventure games natively using Linux ScummVM.',
      icon: '📜',
    },
    em: {
      name: 'Proton-EM (Etaash Mathamsetty Proton)',
      repo: 'Etaash-mathamsetty/Proton',
      providerType: 'github',
      desc: 'Proton-EM build by Etaash Mathamsetty with performance optimizations, custom Wine patches, and game fixes.',
      icon: '🐺',
    },
    dw: {
      name: 'DWProton (Dawn Winery Proton)',
      repo: 'dawn-winery/dwproton-mirror',
      providerType: 'github',
      desc: 'Dawn Winery Proton (mirror of dawn.wine/dawn-winery/dwproton): Proton-CachyOS base with custom patches for gacha, anime, and anti-cheat-sensitive titles.',
      icon: '🛠️',
    },
    winege: {
      name: 'Wine-GE (GloriousEggroll)',
      repo: 'GloriousEggroll/wine-ge-custom',
      providerType: 'github',
      desc: 'GloriousEggroll standalone Wine-GE builds for Lutris, Heroic, and custom Wine prefixes.',
      icon: '🍷',
    },
    sarek: {
      name: 'Proton-Sarek (Legacy Vulkan 1.1/1.2)',
      repo: 'pythonlover02/Proton-Sarek',
      providerType: 'github',
      desc: 'Custom Proton build with DXVK-Sarek for older GPUs lacking Vulkan 1.3 (archived; superseded by PROTON_DXVK_SAREK=1 in Proton-CachyOS).',
      icon: '🧱',
    },
    northstar: {
      name: 'NorthstarProton (Titanfall 2)',
      repo: 'R2NorthstarTools/NorthstarProton',
      providerType: 'github',
      desc: 'Specialized Proton-TKG build tailored for running Titanfall 2 with the Northstar custom server client on Linux & Steam Deck.',
      icon: '🤖',
    },
    tkg: {
      name: 'Proton-TKG / Wine-TKG',
      repo: 'Frogging-Family/wine-tkg-git',
      providerType: 'github',
      desc: 'Community Frogging-Family Tk-Glitch builds featuring bleeding-edge Wine patches, custom allocators, and experimental gaming tweaks.',
      icon: '⚙️',
    },
    wineland: {
      name: 'Proton-Wineland (Proton-CachyOS Wayland)',
      repo: 'nanomatters/proton-cachyos',
      providerType: 'github',
      desc: 'Proton-Wineland by nanomatters: bleeding-edge Proton-CachyOS build featuring native Wayland driver, OptiScaler, x86_64_v3 / WoW64 builds, and custom HUD.',
      icon: '🍷',
    },
    steamtinkerlaunch: {
      name: 'Steam Tinker Launch (STL)',
      repo: 'sonic2kk/steamtinkerlaunch',
      providerType: 'github',
      desc: 'Versatile Linux wrapper tool for Steam client by sonic2kk enabling game configuration menus, Proton switching, GameScope/GameMode injection, Vortex/MO2 modding, and third-party tools.',
      icon: '🔧',
    },
    kron4ek: {
      name: 'Kron4ek Proton',
      repo: 'Kron4ek/Wine-Builds',
      providerType: 'github',
      desc: 'Kron4ek pre-compiled Proton builds featuring custom Valve Wine with gaming enhancements. Exclusively Proton packages (standalone Wine packages filtered out).',
      icon: '🍷',
    },
    kron4ek_archive: {
      name: 'Kron4ek Proton Archive',
      repo: 'Kron4ek/proton-archive',
      providerType: 'github',
      desc: 'Kron4ek curated archive of standalone Steam Proton versions packaged for direct extraction into Steam compatibilitytools.d.',
      icon: '🏛️',
    },
  };

  // Helper to detect host CPU architecture & flags
  function getHostArchitectureInfo() {
    const nodeArch = process.arch; // e.g. 'x64', 'arm64', 'riscv64'
    let sysArch = nodeArch === 'x64' ? 'x86_64' : nodeArch === 'arm64' ? 'aarch64' : nodeArch;
    let cpuFlags: string[] = [];
    let isV3Capable = false;
    let isV4Capable = false;

    try {
      const { execSync } = require('child_process');
      const unameArch = execSync('uname -m', { encoding: 'utf-8' }).trim();
      if (unameArch) sysArch = unameArch;
    } catch {}

    const isX64 = sysArch === 'x86_64' || sysArch === 'x64' || sysArch === 'amd64';
    const isArm64 = sysArch === 'aarch64' || sysArch === 'arm64';
    const isRiscv64 = sysArch === 'riscv64' || sysArch === 'riscv';

    if (isX64) {
      try {
        if (fs.existsSync('/proc/cpuinfo')) {
          const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf-8');
          const flagsLine = cpuinfo.split('\n').find(line => line.startsWith('flags'));
          if (flagsLine) {
            cpuFlags = flagsLine.split(':')[1]?.trim().split(/\s+/) || [];
            const v3Flags = ['avx', 'avx2', 'bmi1', 'bmi2', 'f16c', 'fma', 'movbe'];
            isV3Capable = v3Flags.every(f => cpuFlags.includes(f));
            const v4Flags = ['avx512f', 'avx512bw', 'avx512cd', 'avx512dq', 'avx512vl'];
            isV4Capable = isV3Capable && v4Flags.every(f => cpuFlags.includes(f));
          }
        }
      } catch {}
    }

    return {
      nodeArch,
      sysArch,
      displayArch: isX64
        ? (isV4Capable ? 'x86_64 (v4)' : isV3Capable ? 'x86_64 (v3 / AVX2)' : 'x86_64 (x64)')
        : sysArch,
      isX64,
      isArm64,
      isRiscv64,
      isV3Capable,
      isV4Capable,
    };
  }

  const SUPPORTED_COMPAT_ARCHIVE_EXTENSIONS = [
    '.tar.zst', '.tar.xz', '.tar.gz', '.tar.bz2',
    '.tzst', '.txz', '.tgz', '.tbz2', '.tar',
  ];

  function isSupportedArchiveUrlOrName(value?: string | null): boolean {
    if (!value || typeof value !== 'string') return false;
    const clean = value.split('?')[0].split('#')[0].toLowerCase().trim();
    if (!clean) return false;
    if (
      clean.endsWith('.torrent') ||
      clean.endsWith('.magnet') ||
      clean.endsWith('.zsync') ||
      clean.endsWith('.metalink') ||
      clean.endsWith('.minisig') ||
      clean.endsWith('.sig') ||
      clean.endsWith('.asc') ||
      clean.endsWith('.b2sum') ||
      clean.endsWith('.7z') ||
      clean.endsWith('.zip') ||
      clean.includes('.pkg.tar.')
    ) {
      return false;
    }
    return SUPPORTED_COMPAT_ARCHIVE_EXTENSIONS.some((ext) => clean.endsWith(ext));
  }

  // Extract filename stem without archive extension
  function getAssetStem(filename: string): string {
    const name = filename.toLowerCase();
    const extensions = [
      '.tar.zst', '.tar.xz', '.tar.gz', '.tar.bz2',
      '.tzst', '.txz', '.tgz', '.tbz2',
      '.zst', '.xz', '.gz', '.bz2',
      '.tar', '.7z', '.zip'
    ];
    for (const ext of extensions) {
      if (name.endsWith(ext)) {
        return name.slice(0, -ext.length);
      }
    }
    return name;
  }

  // Score a release asset against the host architecture
  function scoreAssetForHost(assetName: string, hostInfo: ReturnType<typeof getHostArchitectureInfo>) {
    const name = (assetName || '').toLowerCase().trim();

    if (name.endsWith('.torrent') || name.endsWith('.magnet')) {
      return { score: -10000, archTag: 'torrent', isCompatible: false, isRecommended: false };
    }

    const isChecksum = name.endsWith('.sha512') ||
      name.endsWith('.sha512sum') ||
      name.endsWith('.sha256') ||
      name.endsWith('.sha256sum') ||
      name.endsWith('.sha1') ||
      name.endsWith('.sha1sum') ||
      name.endsWith('.md5') ||
      name.endsWith('.md5sum') ||
      name.endsWith('.sig') ||
      name.endsWith('.asc') ||
      name.endsWith('.minisig') ||
      name.endsWith('.b2sum') ||
      name.endsWith('.sum') ||
      name.endsWith('.zsync') ||
      name.endsWith('.metalink') ||
      name.includes('sha512') ||
      name.includes('sha256') ||
      name.includes('md5sum') ||
      name.includes('checksum');

    if (isChecksum) {
      return { score: -10000, archTag: 'checksum', isCompatible: false, isRecommended: false };
    }

    // Ignore .zip / .7z / Arch .pkg.tar.* packages (Steam compatibility tools use tarballs)
    if (name.endsWith('.zip') || name.endsWith('.7z') || name.includes('.pkg.tar.')) {
      return { score: -10000, archTag: 'unsupported', isCompatible: false, isRecommended: false };
    }

    const isArchive = SUPPORTED_COMPAT_ARCHIVE_EXTENSIONS.some((ext) => name.endsWith(ext));

    if (!isArchive) {
      return { score: -10000, archTag: 'other', isCompatible: false, isRecommended: false };
    }

    const isArm = name.includes('arm64') || name.includes('aarch64') || name.includes('armv7') || name.includes('armhf') || name.includes('arm-');
    const isRiscv = name.includes('riscv64') || name.includes('riscv');
    const isLoong = name.includes('loongarch');
    const isX64Asset = name.includes('x86_64') || name.includes('x86-64') || name.includes('x64') || name.includes('amd64');
    const isV3 = name.includes('-v3') || name.includes('_v3') || name.includes('x86_64_v3') || name.includes('x86_64-v3');
    const isV4 = name.includes('-v4') || name.includes('_v4') || name.includes('x86_64_v4') || name.includes('x86_64-v4');

    let archTag = 'x86_64';
    if (isArm) archTag = 'arm64';
    else if (isRiscv) archTag = 'riscv64';
    else if (isLoong) archTag = 'loongarch64';
    else if (isV4) archTag = 'x86_64-v4';
    else if (isV3) archTag = 'x86_64-v3';
    else if (isX64Asset) archTag = 'x86_64';

    let score = 100;
    let isCompatible = true;
    let isRecommended = false;

    // Compression format preferences (zst > xz > gz > bz2)
    if (name.endsWith('.tar.zst') || name.endsWith('.zst') || name.endsWith('.tzst')) {
      score += 80;
    } else if (name.endsWith('.tar.xz') || name.endsWith('.xz') || name.endsWith('.txz')) {
      score += 60;
    } else if (name.endsWith('.tar.gz') || name.endsWith('.gz') || name.endsWith('.tgz')) {
      score += 40;
    } else if (name.endsWith('.tar.bz2') || name.endsWith('.bz2') || name.endsWith('.tbz2')) {
      score += 20;
    }

    if (hostInfo.isX64) {
      if (isArm || isRiscv || isLoong) {
        score = -5000;
        isCompatible = false;
      } else {
        score += 100;
        if (isX64Asset) score += 50;
        if (isV3) {
          if (hostInfo.isV3Capable) {
            score += 40;
            isRecommended = true;
          } else {
            score -= 30;
          }
        } else if (isV4) {
          if (hostInfo.isV4Capable) {
            score += 50;
            isRecommended = true;
          } else {
            score -= 50;
          }
        } else {
          if (!hostInfo.isV3Capable) {
            isRecommended = true;
          }
        }
      }
    } else if (hostInfo.isArm64) {
      if (isArm) {
        score += 200;
        isRecommended = true;
      } else if (isX64Asset || isRiscv) {
        score = -5000;
        isCompatible = false;
      }
    } else if (hostInfo.isRiscv64) {
      if (isRiscv) {
        score += 200;
        isRecommended = true;
      } else if (isX64Asset || isArm) {
        score = -5000;
        isCompatible = false;
      }
    }

    return { score, archTag, isCompatible, isRecommended };
  }

  // Fallback releases if GitHub API is rate-limited or unavailable
  function getFallbackReleases(providerKey: string, hostInfo: ReturnType<typeof getHostArchitectureInfo>) {
    switch (providerKey) {
      case 'ge': {
        const p1028 = [
          {
            name: 'GE-Proton10-28.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton10-28/GE-Proton10-28.tar.gz',
            sizeBytes: 515000000,
            downloadCount: 64200,
            score: 210,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        const p1026 = [
          {
            name: 'GE-Proton10-26.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton10-26/GE-Proton10-26.tar.gz',
            sizeBytes: 510000000,
            downloadCount: 54100,
            score: 205,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        const p925 = [
          {
            name: 'GE-Proton9-25.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton9-25/GE-Proton9-25.tar.gz',
            sizeBytes: 485000000,
            downloadCount: 38400,
            score: 190,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        const p924 = [
          {
            name: 'GE-Proton9-24.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton9-24/GE-Proton9-24.tar.gz',
            sizeBytes: 482000000,
            downloadCount: 32100,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        const p920 = [
          {
            name: 'GE-Proton9-20.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton9-20/GE-Proton9-20.tar.gz',
            sizeBytes: 479000000,
            downloadCount: 29500,
            score: 175,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        const p832 = [
          {
            name: 'GE-Proton8-32.tar.gz',
            downloadUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton8-32/GE-Proton8-32.tar.gz',
            sizeBytes: 450000000,
            downloadCount: 42000,
            score: 170,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        return [
          {
            id: 901028,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton10-28',
            title: 'GE-Proton10-28',
            publishedAt: '2026-08-14T16:00:00Z',
            body: 'GE-Proton 10 series with PROTON_MEDIA_USE_GST, FSR 4 / DLSS / XeSS auto-upgrade toggles, Wine 10 rebase, and updated protonfixes.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton10-28',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p1028[0],
            allAssets: p1028,
          },
          {
            id: 901026,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton10-26',
            title: 'GE-Proton10-26',
            publishedAt: '2026-06-22T16:00:00Z',
            body: 'GE-Proton 10-26 introducing automated FSR 4, DLSS, and XeSS upscaler binary upgrade flags.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton10-26',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p1026[0],
            allAssets: p1026,
          },
          {
            id: 900925,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton9-25',
            title: 'GE-Proton9-25',
            publishedAt: '2026-02-18T16:00:00Z',
            body: 'GloriousEggroll release with media codecs (WMA/MF), bleeding-edge upstream Wine synchronization, DXVK, and game-specific fixes.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton9-25',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p925[0],
            allAssets: p925,
          },
          {
            id: 900924,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton9-24',
            title: 'GE-Proton9-24',
            publishedAt: '2026-01-28T16:00:00Z',
            body: 'GE-Proton 9-24 with updated VKD3D-Proton, FSR 3 frame generation patches, and video playback improvements.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton9-24',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p924[0],
            allAssets: p924,
          },
          {
            id: 900920,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton9-20',
            title: 'GE-Proton9-20',
            publishedAt: '2025-11-12T16:00:00Z',
            body: 'GE-Proton 9-20 stable gaming release.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton9-20',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p920[0],
            allAssets: p920,
          },
          {
            id: 900832,
            provider: 'ge',
            providerName: 'GE-Proton',
            tagName: 'GE-Proton8-32',
            title: 'GE-Proton8-32',
            publishedAt: '2024-04-10T16:00:00Z',
            body: 'Legacy long-term stable GE-Proton 8.0 build for older titles requiring Proton 8 runtime.',
            htmlUrl: 'https://github.com/GloriousEggroll/proton-ge-custom/releases/tag/GE-Proton8-32',
            repo: 'GloriousEggroll/proton-ge-custom',
            asset: p832[0],
            allAssets: p832,
          },
        ];
      }
      case 'cachyos': {
        const c11Assets = [
          {
            name: 'proton-cachyos-11.0-20260703-slr-x86_64_v3.tar.zst',
            downloadUrl: 'https://github.com/CachyOS/proton-cachyos/releases/download/11.0-20260703/proton-cachyos-11.0-20260703-slr-x86_64_v3.tar.zst',
            sizeBytes: 310000000,
            downloadCount: 16500,
            score: 210,
            archTag: 'x86_64_v3',
            isCompatible: true,
            isRecommended: true,
          },
          {
            name: 'proton-cachyos-11.0-20260703-slr-x86_64.tar.zst',
            downloadUrl: 'https://github.com/CachyOS/proton-cachyos/releases/download/11.0-20260703/proton-cachyos-11.0-20260703-slr-x86_64.tar.zst',
            sizeBytes: 315000000,
            downloadCount: 9200,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          },
        ];
        const c10Assets = [
          {
            name: 'proton-cachyos-10.0-20250623-slr-x86_64_v3.tar.zst',
            downloadUrl: 'https://github.com/CachyOS/proton-cachyos/releases/download/10.0-20250623/proton-cachyos-10.0-20250623-slr-x86_64_v3.tar.zst',
            sizeBytes: 295000000,
            downloadCount: 14200,
            score: 200,
            archTag: 'x86_64_v3',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 811100,
            provider: 'cachyos',
            providerName: 'Proton-CachyOS',
            tagName: '11.0-20260703',
            title: 'Proton-CachyOS 11.0',
            publishedAt: '2026-07-03T12:00:00Z',
            body: 'CachyOS performance-optimized Proton build compiled with x86-64-v3 optimizations, thinLTO, BORE scheduler enhancements, and Wine 11.',
            htmlUrl: 'https://github.com/CachyOS/proton-cachyos/releases/tag/11.0-20260703',
            repo: 'CachyOS/proton-cachyos',
            asset: c11Assets[0],
            allAssets: c11Assets,
          },
          {
            id: 811000,
            provider: 'cachyos',
            providerName: 'Proton-CachyOS',
            tagName: '10.0-20250623',
            title: 'Proton-CachyOS 10.0',
            publishedAt: '2025-06-23T12:00:00Z',
            body: 'CachyOS optimized Proton 10 build with x86-64-v3 vectorization and fast memory allocators.',
            htmlUrl: 'https://github.com/CachyOS/proton-cachyos/releases/tag/10.0-20250623',
            repo: 'CachyOS/proton-cachyos',
            asset: c10Assets[0],
            allAssets: c10Assets,
          },
        ];
      }
      case 'rtsp': {
        const r9 = [
          {
            name: 'Proton-RTSP-9.0-1.tar.gz',
            downloadUrl: 'https://github.com/SpookySkeletons/proton-rtsp/releases/download/v9.0-1/Proton-RTSP-9.0-1.tar.gz',
            sizeBytes: 460000000,
            downloadCount: 7800,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        const r8 = [
          {
            name: 'Proton-RTSP-8.0-3.tar.gz',
            downloadUrl: 'https://github.com/SpookySkeletons/proton-rtsp/releases/download/v8.0-3/Proton-RTSP-8.0-3.tar.gz',
            sizeBytes: 440000000,
            downloadCount: 6500,
            score: 170,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          }
        ];
        return [
          {
            id: 720901,
            provider: 'rtsp',
            providerName: 'Proton-RTSP',
            tagName: 'v9.0-1',
            title: 'Proton-RTSP 9.0-1',
            publishedAt: '2025-09-14T12:00:00Z',
            body: 'Proton-RTSP build with full GStreamer RTSP/RTP/HLS video streaming pipeline for VRChat & Unity AVPro media players.',
            htmlUrl: 'https://github.com/SpookySkeletons/proton-rtsp/releases/tag/v9.0-1',
            repo: 'SpookySkeletons/proton-rtsp',
            asset: r9[0],
            allAssets: r9,
          },
          {
            id: 720803,
            provider: 'rtsp',
            providerName: 'Proton-RTSP',
            tagName: 'v8.0-3',
            title: 'Proton-RTSP 8.0-3',
            publishedAt: '2024-08-01T12:00:00Z',
            body: 'Proton-RTSP 8.0 build with video streaming backend support.',
            htmlUrl: 'https://github.com/SpookySkeletons/proton-rtsp/releases/tag/v8.0-3',
            repo: 'SpookySkeletons/proton-rtsp',
            asset: r8[0],
            allAssets: r8,
          },
        ];
      }
      case 'luxtorpeda': {
        const l76 = [
          {
            name: 'luxtorpeda-v76.3.0.tar.xz',
            downloadUrl: 'https://github.com/luxtorpeda-dev/luxtorpeda/releases/download/v76.3.0/luxtorpeda-v76.3.0.tar.xz',
            sizeBytes: 23429136,
            downloadCount: 18900,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 617630,
            provider: 'luxtorpeda',
            providerName: 'Luxtorpeda',
            tagName: 'v76.3.0',
            title: 'Luxtorpeda v76.3.0',
            publishedAt: '2026-05-10T02:44:39Z',
            body: 'Steam compatibility tool to run native Linux game engines for Windows/DOS games seamlessly (GitHub mirror fallback).',
            htmlUrl: 'https://github.com/luxtorpeda-dev/luxtorpeda/releases/tag/v76.3.0',
            repo: 'luxtorpeda-dev/luxtorpeda',
            asset: l76[0],
            allAssets: l76,
          }
        ];
      }
      case 'boxtron': {
        const bAssets = [
          {
            name: 'boxtron-0.5.4.tar.xz',
            downloadUrl: 'https://github.com/dreamer/boxtron/releases/download/v0.5.4/boxtron-0.5.4.tar.xz',
            sizeBytes: 1200000,
            downloadCount: 5400,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 510504,
            provider: 'boxtron',
            providerName: 'Boxtron',
            tagName: 'v0.5.4',
            title: 'Boxtron v0.5.4',
            publishedAt: '2025-05-18T10:00:00Z',
            body: 'Steam Play compatibility tool to run DOS games natively with Linux DOSBox / DOSBox-Staging and MIDI support.',
            htmlUrl: 'https://github.com/dreamer/boxtron/releases/tag/v0.5.4',
            repo: 'dreamer/boxtron',
            asset: bAssets[0],
            allAssets: bAssets,
          }
        ];
      }
      case 'roberta': {
        const rAssets = [
          {
            name: 'roberta-0.1.1.tar.xz',
            downloadUrl: 'https://github.com/dreamer/roberta/releases/download/v0.1.1/roberta-0.1.1.tar.xz',
            sizeBytes: 950000,
            downloadCount: 3800,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 410101,
            provider: 'roberta',
            providerName: 'Roberta',
            tagName: 'v0.1.1',
            title: 'Roberta v0.1.1',
            publishedAt: '2025-04-12T10:00:00Z',
            body: 'Steam Play compatibility tool to run point-and-click adventure games using native Linux ScummVM.',
            htmlUrl: 'https://github.com/dreamer/roberta/releases/tag/v0.1.1',
            repo: 'dreamer/roberta',
            asset: rAssets[0],
            allAssets: rAssets,
          }
        ];
      }
      case 'em': {
        const emAssets = [
          {
            name: 'Proton-EM-9.0.tar.gz',
            downloadUrl: 'https://github.com/Etaash-mathamsetty/Proton/releases/download/v9.0/Proton-EM-9.0.tar.gz',
            sizeBytes: 420000000,
            downloadCount: 4100,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 310900,
            provider: 'em',
            providerName: 'Proton-EM',
            tagName: 'v9.0',
            title: 'Proton-EM 9.0',
            publishedAt: '2025-08-20T12:00:00Z',
            body: 'Proton-EM build by Etaash Mathamsetty with custom latency reduction patches and gaming fixes.',
            htmlUrl: 'https://github.com/Etaash-mathamsetty/Proton/releases/tag/v9.0',
            repo: 'Etaash-mathamsetty/Proton',
            asset: emAssets[0],
            allAssets: emAssets,
          }
        ];
      }
      case 'dw': {
        const dwAssets = [
          {
            name: 'dwproton-11.0-17-x86_64.tar.xz',
            downloadUrl: 'https://github.com/dawn-winery/dwproton-mirror/releases/download/dwproton-11.0-17/dwproton-11.0-17-x86_64.tar.xz',
            sizeBytes: 430000000,
            downloadCount: 9400,
            score: 200,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 211117,
            provider: 'dw',
            providerName: 'DWProton (Dawn Winery)',
            tagName: 'dwproton-11.0-17',
            title: 'DWProton 11.0-17',
            publishedAt: '2026-11-10T12:00:00Z',
            body: 'Dawn Winery DWProton 11.0-17 (Proton-CachyOS base) with custom anti-cheat, CEF launcher, and gacha game compatibility fixes.',
            htmlUrl: 'https://github.com/dawn-winery/dwproton-mirror/releases/tag/dwproton-11.0-17',
            repo: 'dawn-winery/dwproton-mirror',
            asset: dwAssets[0],
            allAssets: dwAssets,
          }
        ];
      }
      case 'winege': {
        const wgeAssets = [
          {
            name: 'wine-lutris-GE-Proton8-26-x86_64.tar.xz',
            downloadUrl: 'https://github.com/GloriousEggroll/wine-ge-custom/releases/download/GE-Proton8-26/wine-lutris-GE-Proton8-26-x86_64.tar.xz',
            sizeBytes: 225000000,
            downloadCount: 52000,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 210826,
            provider: 'winege',
            providerName: 'Wine-GE',
            tagName: 'GE-Proton8-26',
            title: 'Wine-GE-Proton8-26',
            publishedAt: '2024-03-01T12:00:00Z',
            body: 'GloriousEggroll Wine-GE standalone build for Lutris and Heroic prefixes.',
            htmlUrl: 'https://github.com/GloriousEggroll/wine-ge-custom/releases/tag/GE-Proton8-26',
            repo: 'GloriousEggroll/wine-ge-custom',
            asset: wgeAssets[0],
            allAssets: wgeAssets,
          }
        ];
      }
      case 'sarek': {
        const sarekAssets = [
          {
            name: 'Proton-Sarek10-3.tar.gz',
            downloadUrl: 'https://github.com/pythonlover02/Proton-Sarek/releases/download/Sarek10-3/Proton-Sarek10-3.tar.gz',
            sizeBytes: 380000000,
            downloadCount: 7800,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 410003,
            provider: 'sarek',
            providerName: 'Proton-Sarek',
            tagName: 'Sarek10-3',
            title: 'Proton-Sarek 10-3 (Legacy Vulkan)',
            publishedAt: '2025-07-01T12:00:00Z',
            body: 'Custom Proton bundling DXVK-Sarek for older GPUs supporting Vulkan 1.1/1.2 without Vulkan 1.3. (Project archived; use PROTON_DXVK_SAREK=1 in Proton-CachyOS for newer updates).',
            htmlUrl: 'https://github.com/pythonlover02/Proton-Sarek/releases/tag/Sarek10-3',
            repo: 'pythonlover02/Proton-Sarek',
            asset: sarekAssets[0],
            allAssets: sarekAssets,
          }
        ];
      }
      case 'northstar': {
        const nsAssets = [
          {
            name: 'NorthstarProton8-28.tar.gz',
            downloadUrl: 'https://github.com/R2NorthstarTools/NorthstarProton/releases/download/Northstar8-28/NorthstarProton8-28.tar.gz',
            sizeBytes: 410000000,
            downloadCount: 15200,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 510828,
            provider: 'northstar',
            providerName: 'NorthstarProton',
            tagName: 'Northstar8-28',
            title: 'NorthstarProton 8-28',
            publishedAt: '2024-02-15T12:00:00Z',
            body: 'Custom Proton-TKG build tailored for Titanfall 2 Northstar modded client on Linux and Steam Deck.',
            htmlUrl: 'https://github.com/R2NorthstarTools/NorthstarProton/releases/tag/Northstar8-28',
            repo: 'R2NorthstarTools/NorthstarProton',
            asset: nsAssets[0],
            allAssets: nsAssets,
          }
        ];
      }
      case 'tkg': {
        // Frogging-Family/wine-tkg-git only ships build scripts and occasional source/Arch packages;
        // do not advertise non-downloadable HTML release pages as fallback entries.
        return [];
      }
      case 'wineland': {
        const wAssets = [
          {
            name: 'proton-wineland-11.0-x86_64_v3.tar.zst',
            downloadUrl: 'https://github.com/nanomatters/proton-cachyos/releases/download/v11.0/proton-wineland-11.0-x86_64_v3.tar.zst',
            sizeBytes: 310000000,
            downloadCount: 11200,
            score: 200,
            archTag: 'x86_64_v3',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 111100,
            provider: 'wineland',
            providerName: 'Proton-Wineland',
            tagName: 'v11.0',
            title: 'Proton-Wineland 11.0',
            publishedAt: '2026-05-15T12:00:00Z',
            body: 'Bleeding-edge Proton-CachyOS build with native Wayland driver, OptiScaler, and custom performance HUD.',
            htmlUrl: 'https://github.com/nanomatters/proton-cachyos/releases/tag/v11.0',
            repo: 'nanomatters/proton-cachyos',
            asset: wAssets[0],
            allAssets: wAssets,
          }
        ];
      }
      case 'steamtinkerlaunch': {
        const stlAssets = [
          {
            name: 'steamtinkerlaunch-v12.12.tar.gz',
            downloadUrl: 'https://github.com/sonic2kk/steamtinkerlaunch/archive/refs/tags/v12.12.tar.gz',
            sizeBytes: 2500000,
            downloadCount: 19800,
            score: 180,
            archTag: 'Universal',
            isCompatible: true,
            isRecommended: true,
          }
        ];
        return [
          {
            id: 121200,
            provider: 'steamtinkerlaunch',
            providerName: 'Steam Tinker Launch (STL)',
            tagName: 'v12.12',
            title: 'Steam Tinker Launch v12.12',
            publishedAt: '2025-10-25T12:00:00Z',
            body: 'Versatile Linux wrapper tool for Steam client by sonic2kk enabling game configuration menus, Proton switching, GameScope/GameMode injection, and Vortex/MO2 modding.',
            htmlUrl: 'https://github.com/sonic2kk/steamtinkerlaunch/releases/tag/v12.12',
            repo: 'sonic2kk/steamtinkerlaunch',
            asset: stlAssets[0],
            allAssets: stlAssets,
          }
        ];
      }
      case 'kron4ek': {
        const v11Assets = [
          {
            name: 'proton-11.0-2-amd64.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/download/11.0-2/proton-11.0-2-amd64.tar.xz',
            sizeBytes: 156000000,
            downloadCount: 1420,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          },
        ];
        const v10Assets = [
          {
            name: 'proton-10.0-3-amd64-wow64.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/download/10.0-3/proton-10.0-3-amd64-wow64.tar.xz',
            sizeBytes: 148000000,
            downloadCount: 2150,
            score: 185,
            archTag: 'x86_64 WoW64',
            isCompatible: true,
            isRecommended: true,
          },
          {
            name: 'proton-10.0-3-amd64.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/download/10.0-3/proton-10.0-3-amd64.tar.xz',
            sizeBytes: 142000000,
            downloadCount: 1890,
            score: 175,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: false,
          },
        ];
        const v9Assets = [
          {
            name: 'proton-9.0-2-amd64.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/download/9.0-2/proton-9.0-2-amd64.tar.xz',
            sizeBytes: 139000000,
            downloadCount: 3410,
            score: 170,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          },
        ];
        return [
          {
            id: 991102,
            provider: 'kron4ek',
            providerName: 'Kron4ek Proton',
            tagName: '11.0-2',
            title: 'Proton 11.0-2',
            publishedAt: '2026-03-01T12:00:00Z',
            body: 'Kron4ek pre-compiled Proton 11.0 build with Valve Wine gaming patches. Pure Proton build (Wine-only builds excluded).',
            htmlUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/tag/11.0-2',
            repo: 'Kron4ek/Wine-Builds',
            asset: v11Assets[0],
            allAssets: v11Assets,
          },
          {
            id: 991003,
            provider: 'kron4ek',
            providerName: 'Kron4ek Proton',
            tagName: '10.0-3',
            title: 'Proton 10.0-3',
            publishedAt: '2025-11-15T12:00:00Z',
            body: 'Kron4ek pre-compiled Proton 10.0 build with Valve Wine gaming patches and WoW64 support. Pure Proton build.',
            htmlUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/tag/10.0-3',
            repo: 'Kron4ek/Wine-Builds',
            asset: v10Assets[0],
            allAssets: v10Assets,
          },
          {
            id: 990902,
            provider: 'kron4ek',
            providerName: 'Kron4ek Proton',
            tagName: '9.0-2',
            title: 'Proton 9.0-2',
            publishedAt: '2025-06-20T12:00:00Z',
            body: 'Kron4ek pre-compiled Proton 9.0 build with Valve Wine gaming patches. Pure Proton build.',
            htmlUrl: 'https://github.com/Kron4ek/Wine-Builds/releases/tag/9.0-2',
            repo: 'Kron4ek/Wine-Builds',
            asset: v9Assets[0],
            allAssets: v9Assets,
          },
        ];
      }
      case 'kron4ek_archive': {
        const p9Assets = [
          {
            name: 'Proton-9.0-3.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/proton-archive/releases/download/9.0-3/Proton-9.0-3.tar.xz',
            sizeBytes: 210000000,
            downloadCount: 4120,
            score: 180,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          },
        ];
        const p8Assets = [
          {
            name: 'Proton-8.0-5.tar.xz',
            downloadUrl: 'https://github.com/Kron4ek/proton-archive/releases/download/8.0-5/Proton-8.0-5.tar.xz',
            sizeBytes: 195000000,
            downloadCount: 5230,
            score: 170,
            archTag: 'x86_64',
            isCompatible: true,
            isRecommended: true,
          },
        ];
        return [
          {
            id: 980903,
            provider: 'kron4ek_archive',
            providerName: 'Kron4ek Proton Archive',
            tagName: '9.0-3',
            title: 'Proton 9.0-3 (Steam Archive)',
            publishedAt: '2025-10-10T12:00:00Z',
            body: 'Kron4ek archive of official Steam Proton 9.0-3, packaged for direct extraction into compatibilitytools.d.',
            htmlUrl: 'https://github.com/Kron4ek/proton-archive/releases/tag/9.0-3',
            repo: 'Kron4ek/proton-archive',
            asset: p9Assets[0],
            allAssets: p9Assets,
          },
          {
            id: 980805,
            provider: 'kron4ek_archive',
            providerName: 'Kron4ek Proton Archive',
            tagName: '8.0-5',
            title: 'Proton 8.0-5 (Steam Archive)',
            publishedAt: '2024-05-15T12:00:00Z',
            body: 'Kron4ek archive of official Steam Proton 8.0-5, packaged for direct extraction into compatibilitytools.d.',
            htmlUrl: 'https://github.com/Kron4ek/proton-archive/releases/tag/8.0-5',
            repo: 'Kron4ek/proton-archive',
            asset: p8Assets[0],
            allAssets: p8Assets,
          },
        ];
      }
      default:
        return [];
    }
  }

  function filterValidReleases(releases: any[]) {
    return (releases || [])
      .map((rel: any) => {
        const validAssets = (rel?.allAssets || []).filter(
          (a: any) =>
            a &&
            a.name &&
            a.downloadUrl &&
            isSupportedArchiveUrlOrName(a.name) &&
            isSupportedArchiveUrlOrName(a.downloadUrl)
        );
        const primary =
          rel?.asset &&
          rel.asset.downloadUrl &&
          isSupportedArchiveUrlOrName(rel.asset.name) &&
          isSupportedArchiveUrlOrName(rel.asset.downloadUrl)
            ? rel.asset
            : validAssets[0] || null;
        return {
          ...rel,
          asset: primary,
          allAssets: validAssets,
        };
      })
      .filter((rel: any) => rel.asset && rel.asset.downloadUrl && rel.allAssets.length > 0);
  }

  const RELEASE_CACHE_TTL_MS = 15 * 60 * 1000;
  const FALLBACK_CACHE_TTL_MS = 2 * 60 * 1000;

  interface RepoReleaseCacheEntry {
    releases: any[];
    fetchedAt: number;
    etag?: string;
    source: 'api' | 'atom' | 'fallback';
  }

  const releaseCache = new Map<string, RepoReleaseCacheEntry>();
  const inFlightReleaseFetches = new Map<string, Promise<any[]>>();
  let githubRateLimitResetAt = 0;
  let lastGitHubRateLimitWarnAt = 0;

  function warnGitHubRateLimitOnce(resetAtMs: number) {
    const now = Date.now();
    if (now - lastGitHubRateLimitWarnAt < 60 * 1000) return;
    lastGitHubRateLimitWarnAt = now;
    const resetTime = new Date(resetAtMs).toLocaleTimeString();
    console.warn(
      `GitHub REST API rate limit reached (resets around ${resetTime}). Falling back to cached / public release feeds. Tip: set an optional GITHUB_TOKEN in .env for 5,000 req/hr.`
    );
  }

  function formatFetchErrorSummary(err: unknown): string {
    if (!err || typeof err !== 'object') return String(err);
    const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string; name?: string } };
    const code = e.cause?.code || e.code || e.cause?.name || e.name;
    const msg = e.cause?.message || e.message || 'Unknown network error';
    return code ? `${code}${msg && msg !== code ? ` (${msg})` : ''}` : msg;
  }

  function decodeXmlEntities(text: string): string {
    return text
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/g, "'");
  }

  function parseHumanFileSize(label?: string | null): number {
    if (!label) return 0;
    const match = label.match(/(\d+(?:\.\d+)?)\s*(Bytes|B|KB|KiB|MB|MiB|GB|GiB)/i);
    if (!match) return 0;
    const value = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 'gb' || unit === 'gib') return Math.round(value * 1024 * 1024 * 1024);
    if (unit === 'mb' || unit === 'mib') return Math.round(value * 1024 * 1024);
    if (unit === 'kb' || unit === 'kib') return Math.round(value * 1024);
    return Math.round(value);
  }

  function parseRawReleaseList(
    data: any[],
    repoOwnerAndName: string,
    providerKey: string,
    isCodeberg: boolean,
    hostInfo: ReturnType<typeof getHostArchitectureInfo>
  ) {
    const parsedReleases = data.map((rel: any) => {
      let rawAssets = rel.assets || [];

      if (providerKey === 'kron4ek') {
        // Strictly Proton versions, EXCLUDING standalone Wine versions!
        rawAssets = rawAssets.filter((a: any) => {
          const n = (a.name || '').toLowerCase();
          return n.startsWith('proton-') || n.startsWith('proton_') || n.startsWith('wine-proton-') || (n.includes('proton') && !n.includes('wine'));
        });
      } else if (providerKey === 'boxtron') {
        rawAssets = rawAssets.filter((a: any) => a.name && a.name.toLowerCase().startsWith('boxtron'));
      } else if (providerKey === 'roberta') {
        rawAssets = rawAssets.filter((a: any) => a.name && a.name.toLowerCase().startsWith('roberta'));
      } else if (providerKey === 'steamtinkerlaunch' && rawAssets.length === 0) {
        const tag = rel.tag_name || 'latest';
        rawAssets = [
          {
            name: `steamtinkerlaunch-${tag}.tar.gz`,
            browser_download_url: `https://github.com/${repoOwnerAndName}/archive/refs/tags/${tag}.tar.gz`,
            size: 1572864,
            download_count: 0,
          }
        ];
      }

      const processedAssets = rawAssets
        .filter((a: any) =>
          a &&
          a.name &&
          a.browser_download_url &&
          isSupportedArchiveUrlOrName(a.name) &&
          isSupportedArchiveUrlOrName(a.browser_download_url)
        )
        .map((a: any) => {
          const evaluation = scoreAssetForHost(a.name, hostInfo);
          return {
            name: a.name,
            downloadUrl: a.browser_download_url,
            sizeBytes: a.size,
            downloadCount: a.download_count,
            score: evaluation.score,
            archTag: evaluation.archTag,
            isCompatible: evaluation.isCompatible,
            isRecommended: evaluation.isRecommended,
          };
        })
        .filter((a: any) => a.score > -9000);

      // Sort by score descending (so tar.zst and recommended archs come first)
      processedAssets.sort((a: any, b: any) => b.score - a.score);

      // Deduplicate assets for the same build/stem, keeping the highest scoring format (e.g. tar.zst over tar.gz)
      const seenStems = new Set<string>();
      const deduplicatedAssets: typeof processedAssets = [];
      for (const asset of processedAssets) {
        const stemKey = `${getAssetStem(asset.name)}_${asset.archTag}`;
        if (!seenStems.has(stemKey)) {
          seenStems.add(stemKey);
          deduplicatedAssets.push(asset);
        }
      }

      const primaryAsset = deduplicatedAssets[0] || null;

      return {
        id: rel.id,
        provider: providerKey,
        providerName: RUNNER_REPOS[providerKey]?.name || providerKey,
        tagName: rel.tag_name,
        title: rel.name || rel.tag_name,
        publishedAt: rel.published_at,
        body: rel.body || '',
        htmlUrl: rel.html_url || (isCodeberg ? `https://codeberg.org/${repoOwnerAndName}/releases/tag/${rel.tag_name}` : `https://github.com/${repoOwnerAndName}/releases/tag/${rel.tag_name}`),
        repo: repoOwnerAndName,
        asset: primaryAsset,
        allAssets: deduplicatedAssets,
      };
    });

    return filterValidReleases(parsedReleases);
  }

  // Fallback for GitHub when the unauthenticated REST API (60 req/hr) returns HTTP 403/429.
  // Public releases.atom + expanded_assets HTML are not counted against the REST API rate limit.
  async function fetchGitHubReleasesFromAtomFeed(
    repoOwnerAndName: string,
    providerKey: string,
    hostInfo: ReturnType<typeof getHostArchitectureInfo>
  ): Promise<any[] | null> {
    const atomRes = await fetch(`https://github.com/${repoOwnerAndName}/releases.atom`, {
      headers: {
        'User-Agent': 'ProtonLaunchOptionsManager/1.0',
        'Accept': 'application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    if (!atomRes.ok) return null;

    const xml = await atomRes.text();
    const maxEntries = (providerKey === 'kron4ek' || providerKey === 'kron4ek_archive' || providerKey === 'em') ? 8 : 5;
    const entryMatches = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, maxEntries);
    if (entryMatches.length === 0) return [];

    const rawReleases = await Promise.all(
      entryMatches.map(async (match, idx) => {
        const block = match[1];
        const linkMatch = block.match(/<link[^>]+href="([^"]+)"/);
        const htmlUrl = linkMatch ? decodeXmlEntities(linkMatch[1]) : '';
        const tagPart = htmlUrl.split('/releases/tag/')[1] || '';
        const tagName = tagPart ? decodeURIComponent(tagPart) : '';
        if (!tagName) return null;

        const resolvedRepo = htmlUrl.startsWith('https://github.com/')
          ? htmlUrl.replace(/^https:\/\/github\.com\//, '').split('/releases/tag/')[0] || repoOwnerAndName
          : repoOwnerAndName;

        const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/);
        const updatedMatch = block.match(/<updated>([^<]+)<\/updated>/);
        const contentMatch = block.match(/<content[^>]*>([\s\S]*?)<\/content>/);

        const title = titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : tagName;
        const publishedAt = updatedMatch ? updatedMatch[1].trim() : new Date().toISOString();
        const body = contentMatch
          ? decodeXmlEntities(contentMatch[1])
              .replace(/<br\s*\/?>/gi, '\n')
              .replace(/<\/p>/gi, '\n')
              .replace(/<\/li>/gi, '\n')
              .replace(/<[^>]+>/g, '')
              .replace(/\n{3,}/g, '\n\n')
              .trim()
          : '';

        const assets: Array<{ name: string; browser_download_url: string; size: number; download_count?: number }> = [];
        try {
          const expUrl = `https://github.com/${resolvedRepo}/releases/expanded_assets/${encodeURIComponent(tagName)}`;
          const expRes = await fetch(expUrl, {
            headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
            redirect: 'follow',
            signal: AbortSignal.timeout(8000),
          });
          if (expRes.ok) {
            const html = await expRes.text();
            const liBlocks = [...html.matchAll(/<li[\s\S]*?<\/li>/g)];
            for (const li of liBlocks) {
              const hrefMatch = li[0].match(/href="([^"]*\/releases\/download\/[^"]+)"/);
              if (!hrefMatch) continue;
              const relHref = decodeXmlEntities(hrefMatch[1]);
              const fullUrl = relHref.startsWith('http') ? relHref : `https://github.com${relHref}`;
              const fileName = decodeURIComponent(relHref.split('/').pop() || '');
              const sizeMatch = li[0].match(/(\d+(?:\.\d+)?\s*(?:Bytes|KB|KiB|MB|MiB|GB|GiB))/i);
              assets.push({
                name: fileName,
                browser_download_url: fullUrl,
                size: parseHumanFileSize(sizeMatch?.[1]),
              });
            }
          }
        } catch {
          // Ignore single expanded_assets timeout and continue with remaining tags
        }

        return {
          id: `${providerKey}-${tagName}-${idx}`,
          tag_name: tagName,
          name: title || tagName,
          published_at: publishedAt,
          body,
          html_url: htmlUrl,
          assets,
        };
      })
    );

    const validRaw = rawReleases.filter(Boolean) as any[];
    return parseRawReleaseList(validRaw, repoOwnerAndName, providerKey, false, hostInfo);
  }

  async function fetchReleasesFromEndpoint(
    repoOwnerAndName: string,
    providerKey: string,
    providerType: 'github' | 'codeberg',
    hostInfo: ReturnType<typeof getHostArchitectureInfo>,
    cachedEntry?: RepoReleaseCacheEntry
  ): Promise<{ releases: any[]; etag?: string; notModified?: boolean; rateLimited?: boolean } | null> {
    const isCodeberg = providerType === 'codeberg';

    if (!isCodeberg && Date.now() < githubRateLimitResetAt) {
      return { releases: [], rateLimited: true };
    }

    const limitCount = (providerKey === 'kron4ek' || providerKey === 'kron4ek_archive') ? 30 : 12;
    const apiUrl = isCodeberg
      ? `https://codeberg.org/api/v1/repos/${repoOwnerAndName}/releases?limit=${limitCount}`
      : `https://api.github.com/repos/${repoOwnerAndName}/releases?per_page=${limitCount}`;

    const headers: Record<string, string> = {
      'User-Agent': 'ProtonLaunchOptionsManager/1.0',
      'Accept': isCodeberg ? 'application/json' : 'application/vnd.github.v3+json',
    };
    if (!isCodeberg && process.env.GITHUB_TOKEN) {
      headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    if (cachedEntry?.etag && cachedEntry.source === 'api') {
      headers['If-None-Match'] = cachedEntry.etag;
    }

    const res = await fetch(apiUrl, {
      headers,
      signal: AbortSignal.timeout(8000),
    });

    if (res.status === 304 && cachedEntry) {
      return { releases: cachedEntry.releases, etag: cachedEntry.etag, notModified: true };
    }

    if (!isCodeberg && (res.status === 403 || res.status === 429)) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetHeader = res.headers.get('x-ratelimit-reset');
      let bodyText = '';
      try { bodyText = await res.text(); } catch {}
      const isRateLimit =
        res.status === 429 ||
        remaining === '0' ||
        bodyText.toLowerCase().includes('rate limit');

      if (isRateLimit) {
        const parsedResetMs = resetHeader ? parseInt(resetHeader, 10) * 1000 : 0;
        githubRateLimitResetAt = parsedResetMs > Date.now()
          ? parsedResetMs
          : Date.now() + 15 * 60 * 1000;
        warnGitHubRateLimitOnce(githubRateLimitResetAt);
        return { releases: [], rateLimited: true };
      }
      console.warn(`Release API (${providerKey}: ${repoOwnerAndName} [${providerType}]) returned HTTP ${res.status}`);
      return null;
    }

    if (!res.ok) {
      console.warn(`Release API (${providerKey}: ${repoOwnerAndName} [${providerType}]) returned HTTP ${res.status}`);
      return null;
    }

    const data = await res.json();
    if (!Array.isArray(data)) return null;

    const releases = parseRawReleaseList(data, repoOwnerAndName, providerKey, isCodeberg, hostInfo);
    const etag = res.headers.get('etag') || undefined;
    return { releases, etag };
  }

  // Helper to query GitHub / Codeberg releases for a repo (with ETag cache, Atom feed fallback & optional mirror)
  async function fetchRepoReleases(
    repoOwnerAndName: string,
    providerKey: string,
    hostInfo: ReturnType<typeof getHostArchitectureInfo>,
    forceRefresh = false
  ): Promise<any[]> {
    const cacheKey = `${providerKey}:${hostInfo.sysArch}:${hostInfo.isV3Capable ? 'v3' : 'base'}:${hostInfo.isV4Capable ? 'v4' : ''}`;
    const cached = releaseCache.get(cacheKey);
    const now = Date.now();

    if (!forceRefresh && cached) {
      const ttl = cached.source === 'fallback' ? FALLBACK_CACHE_TTL_MS : RELEASE_CACHE_TTL_MS;
      if (now - cached.fetchedAt < ttl) {
        return cached.releases;
      }
    }

    const existingFlight = inFlightReleaseFetches.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async (): Promise<any[]> => {
      const providerInfo = RUNNER_REPOS[providerKey];
      const primaryType: 'github' | 'codeberg' = providerInfo?.providerType === 'codeberg' ? 'codeberg' : 'github';
      let wasRateLimited = false;

      try {
        const primaryResult = await fetchReleasesFromEndpoint(repoOwnerAndName, providerKey, primaryType, hostInfo, cached);
        if (primaryResult?.rateLimited) {
          wasRateLimited = true;
        } else if (primaryResult !== null) {
          releaseCache.set(cacheKey, {
            releases: primaryResult.releases,
            fetchedAt: Date.now(),
            etag: primaryResult.etag,
            source: 'api',
          });
          return primaryResult.releases;
        }
      } catch (err) {
        console.warn(`Could not reach ${primaryType} for ${repoOwnerAndName}: ${formatFetchErrorSummary(err)}`);
      }

      // If GitHub API returned 403/429 rate limit, reuse live cached data if available (when not force-refreshing),
      // otherwise fetch via GitHub's public releases.atom feed (not limited by the 60 req/hr REST API quota).
      if (primaryType === 'github' && wasRateLimited) {
        if (cached && cached.source !== 'fallback' && !forceRefresh) {
          return cached.releases;
        }
        try {
          const atomReleases = await fetchGitHubReleasesFromAtomFeed(repoOwnerAndName, providerKey, hostInfo);
          if (atomReleases !== null) {
            releaseCache.set(cacheKey, {
              releases: atomReleases,
              fetchedAt: Date.now(),
              etag: cached?.etag,
              source: 'atom',
            });
            return atomReleases;
          }
        } catch (atomErr) {
          console.warn(`Atom feed fallback for ${repoOwnerAndName} failed: ${formatFetchErrorSummary(atomErr)}`);
        }
      }

      if (providerInfo?.fallbackRepo) {
        const mirrorType: 'github' | 'codeberg' = providerInfo.fallbackProviderType || 'github';
        try {
          const mirrorResult = await fetchReleasesFromEndpoint(providerInfo.fallbackRepo, providerKey, mirrorType, hostInfo);
          if (mirrorResult && !mirrorResult.rateLimited) {
            releaseCache.set(cacheKey, {
              releases: mirrorResult.releases,
              fetchedAt: Date.now(),
              etag: mirrorResult.etag,
              source: 'api',
            });
            return mirrorResult.releases;
          }
          if (mirrorType === 'github' && mirrorResult?.rateLimited) {
            const atomMirror = await fetchGitHubReleasesFromAtomFeed(providerInfo.fallbackRepo, providerKey, hostInfo);
            if (atomMirror !== null) {
              releaseCache.set(cacheKey, {
                releases: atomMirror,
                fetchedAt: Date.now(),
                source: 'atom',
              });
              return atomMirror;
            }
          }
        } catch (mirrorErr) {
          console.warn(`Fallback mirror (${mirrorType}: ${providerInfo.fallbackRepo}) failed: ${formatFetchErrorSummary(mirrorErr)}`);
        }
      }

      // If we previously had real live releases in memory, prefer returning them over static defaults
      if (cached && cached.source !== 'fallback') {
        return cached.releases;
      }

      const fallbackReleases = filterValidReleases(getFallbackReleases(providerKey, hostInfo));
      releaseCache.set(cacheKey, {
        releases: fallbackReleases,
        fetchedAt: Date.now(),
        source: 'fallback',
      });
      return fallbackReleases;
    })();

    inFlightReleaseFetches.set(cacheKey, work);
    try {
      return await work;
    } finally {
      inFlightReleaseFetches.delete(cacheKey);
    }
  }

  // Fetch available Proton releases from GitHub / Codeberg
  app.get('/api/proton-runners/releases', async (req, res) => {
    try {
      const requestedProvider = req.query.provider ? String(req.query.provider).toLowerCase() : 'all';
      const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
      const hostInfo = getHostArchitectureInfo();

      let releases: any[] = [];

      if (requestedProvider !== 'all' && RUNNER_REPOS[requestedProvider]) {
        releases = await fetchRepoReleases(RUNNER_REPOS[requestedProvider].repo, requestedProvider, hostInfo, forceRefresh);
      } else {
        // Fetch all known providers concurrently without letting one timeout block/fail the rest
        const repoPromises = Object.entries(RUNNER_REPOS).map(([key, info]) =>
          fetchRepoReleases(info.repo, key, hostInfo, forceRefresh)
        );
        const settled = await Promise.allSettled(repoPromises);
        releases = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
      }

      return res.json({
        success: true,
        count: releases.length,
        rateLimited: Date.now() < githubRateLimitResetAt,
        releases,
        providers: RUNNER_REPOS,
        hostSystem: hostInfo,
      });
    } catch (err) {
      console.error('Proton releases API error:', err);
      return res.status(500).json({ error: 'Failed fetching Proton runner releases' });
    }
  });

  // Rescan runner GitHub repositories for new Proton & runtime environment flags
  app.get('/api/proton-runners/scan-flags', async (req, res) => {
    try {
      const runnerSources = [
        {
          id: 'valve-proton-9',
          name: 'Valve Proton 9.0',
          repo: 'ValveSoftware/Proton',
          branch: 'proton_9.0',
          file: 'proton',
          url: 'https://raw.githubusercontent.com/ValveSoftware/Proton/proton_9.0/proton',
          webUrl: 'https://github.com/ValveSoftware/Proton/tree/proton_9.0',
          icon: '🎮',
        },
        {
          id: 'valve-proton-master',
          name: 'Valve Proton (Bleeding-Edge / Next)',
          repo: 'ValveSoftware/Proton',
          branch: 'master',
          file: 'proton',
          url: 'https://raw.githubusercontent.com/ValveSoftware/Proton/master/proton',
          webUrl: 'https://github.com/ValveSoftware/Proton',
          icon: '⚡',
        },
        {
          id: 'ge-proton',
          name: 'GE-Proton (GloriousEggroll)',
          repo: 'GloriousEggroll/proton-ge-custom',
          branch: 'master',
          file: 'proton',
          url: 'https://raw.githubusercontent.com/GloriousEggroll/proton-ge-custom/master/proton',
          webUrl: 'https://github.com/GloriousEggroll/proton-ge-custom',
          icon: '🔥',
        },
        {
          id: 'proton-cachyos',
          name: 'Proton-CachyOS',
          repo: 'CachyOS/proton-cachyos',
          branch: 'cachyos_10.0_20250623/main',
          file: 'proton',
          url: 'https://raw.githubusercontent.com/CachyOS/proton-cachyos/cachyos_10.0_20250623/main/proton',
          webUrl: 'https://github.com/CachyOS/proton-cachyos',
          icon: '🚀',
        },
        {
          id: 'proton-em',
          name: 'Proton-EM (Etaash Mathamsetty)',
          repo: 'Etaash-mathamsetty/Proton',
          branch: 'master',
          file: 'proton',
          url: 'https://raw.githubusercontent.com/Etaash-mathamsetty/Proton/master/proton',
          webUrl: 'https://github.com/Etaash-mathamsetty/Proton',
          icon: '🐺',
        },
        {
          id: 'proton-rtsp',
          name: 'Proton-RTSP (SpookySkeletons)',
          repo: 'SpookySkeletons/proton-rtsp',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/SpookySkeletons/proton-rtsp/master/README.md',
          webUrl: 'https://github.com/SpookySkeletons/proton-rtsp',
          icon: '📹',
        },
        {
          id: 'umu-launcher',
          name: 'UMU Unified Wine Launcher',
          repo: 'Open-Wine-Components/umu-launcher',
          branch: 'main',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/Open-Wine-Components/umu-launcher/main/README.md',
          webUrl: 'https://github.com/Open-Wine-Components/umu-launcher',
          icon: '🍷',
        },
        {
          id: 'vkd3d-proton',
          name: 'VKD3D-Proton (Direct3D 12)',
          repo: 'HansKristian-Work/vkd3d-proton',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/HansKristian-Work/vkd3d-proton/master/README.md',
          webUrl: 'https://github.com/HansKristian-Work/vkd3d-proton',
          icon: '⚡',
        },
        {
          id: 'dxvk',
          name: 'DXVK (Direct3D 9/10/11)',
          repo: 'doitsujin/dxvk',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/doitsujin/dxvk/master/README.md',
          webUrl: 'https://github.com/doitsujin/dxvk',
          icon: '🛡️',
        },
        {
          id: 'dlss5vk-layer',
          name: 'DLSS5VKLayer (bmitch87)',
          repo: 'bmitch87/DLSS5VKLayer',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/bmitch87/DLSS5VKLayer/master/README.md',
          webUrl: 'https://github.com/bmitch87/DLSS5VKLayer',
          icon: '👁️',
        },
        {
          id: 'vkbasalt-layer',
          name: 'vkBasalt (DadSchoorse)',
          repo: 'DadSchoorse/vkbasalt',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/DadSchoorse/vkbasalt/master/README.md',
          webUrl: 'https://github.com/DadSchoorse/vkbasalt',
          icon: '🎨',
        },
        {
          id: 'proton-wineland',
          name: 'Proton-Wineland (nanomatters)',
          repo: 'nanomatters/proton-cachyos',
          branch: 'cachyos_main',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/nanomatters/proton-cachyos/cachyos_main/README.md',
          webUrl: 'https://github.com/nanomatters/proton-cachyos',
          icon: '🍷',
        },
        {
          id: 'steamtinkerlaunch',
          name: 'Steam Tinker Launch (sonic2kk)',
          repo: 'sonic2kk/steamtinkerlaunch',
          branch: 'master',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/sonic2kk/steamtinkerlaunch/master/README.md',
          webUrl: 'https://github.com/sonic2kk/steamtinkerlaunch',
          icon: '🔧',
        },
        {
          id: 'dwproton',
          name: 'DWProton (Dawn Winery)',
          repo: 'dawn-winery/dwproton-mirror',
          branch: 'main',
          file: 'README.md',
          url: 'https://raw.githubusercontent.com/dawn-winery/dwproton-mirror/main/README.md',
          webUrl: 'https://github.com/dawn-winery/dwproton-mirror',
          icon: '🛠️',
        },
      ];

      const scanPromises = runnerSources.map(async (source) => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);

          const resp = await fetch(source.url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (ProtonLaunchOptionsManager/1.0)',
              'Accept': 'text/plain,application/json,*/*',
            },
            signal: controller.signal,
          });
          clearTimeout(timeoutId);

          if (!resp.ok) {
            return {
              ...source,
              status: 'error',
              httpStatus: resp.status,
              flagsCount: 0,
              flags: [],
              error: `HTTP ${resp.status} ${resp.statusText}`,
            };
          }

          const text = await resp.text();
          // Extract known flag prefixes
          const matched = text.match(/\b(?:PROTON|WINE|DXVK|VKD3D|RADV|GST|UMU|LOW_LATENCY_LAYER|VKBASALT|WAYLANDDRV|STL)_[A-Z0-9_]+\b/g);
          const flagMatches: string[] = matched ? Array.from(matched) : [];
          
          // Special runtime wrappers and commands
          const extraPatterns = [
            'gamemoderun', 'game-performance', 'gamescope', 'mangohud', 
            'obs-gamecapture', 'pyroveil', 'vkbasalt', 'DXVK_NVAPI_VKREFLEX',
            'ENABLE_LSFG', 'ENABLE_VKBASALT', 'DISABLE_SHADER_CACHE',
            'steamtinkerlaunch', 'STL_MENU', 'STL_SKIP', 'STL_WAIT', 'STL_NOLOG',
            'STL_DEBUG', 'STL_EXTCMD', 'STL_VR', 'STL_GAMESCOPE',
            'SteamDeck', 'GAMEID', 'STORE', 'WINEPULSE_FAST_POLLING',
            'WINE_WAYLAND_HDR_PASSTHROUGH', 'PROTON_MEDIA_USE_GST',
            'PROTON_VKD3D_HEAP', 'PROTON_ENABLE_NGX_UPDATER',
            'PROTON_FFX3_UPGRADE', 'PROTON_DISCORD_BRIDGE'
          ];
          for (const pattern of extraPatterns) {
            if (text.includes(pattern)) {
              flagMatches.push(pattern);
            }
          }

          // Deduplicate and filter out internal noise
          const uniqueFlags = Array.from(new Set(flagMatches)).filter(f => 
            typeof f === 'string' &&
            f.length >= 4 && 
            !f.endsWith('_H') && 
            !f.endsWith('_CPP') && 
            !f.startsWith('PROTON_DIR') &&
            !f.startsWith('PROTON_DIST')
          ).sort();

          return {
            ...source,
            status: 'ok',
            httpStatus: 200,
            flagsCount: uniqueFlags.length,
            flags: uniqueFlags,
          };
        } catch (err: any) {
          return {
            ...source,
            status: 'error',
            httpStatus: 0,
            flagsCount: 0,
            flags: [],
            error: err.message || 'Connection failed',
          };
        }
      });

      const scanResults = await Promise.all(scanPromises);

      // Collect union of all discovered unique flags across all runners
      const allUniqueDiscovered = Array.from(new Set(scanResults.flatMap(r => (r && Array.isArray(r.flags) ? r.flags : [])))).filter(Boolean).sort();

      // Build rich flag mapping with sources and occurrences
      const flagSourcesMap: Record<string, { key: string; sources: string[]; count: number }> = {};
      for (const r of scanResults) {
        for (const flag of r.flags || []) {
          if (!flagSourcesMap[flag]) {
            flagSourcesMap[flag] = { key: flag, sources: [], count: 0 };
          }
          if (!flagSourcesMap[flag].sources.includes(r.name)) {
            flagSourcesMap[flag].sources.push(r.name);
          }
          flagSourcesMap[flag].count++;
        }
      }
      const discoveredFlagsList = Object.values(flagSourcesMap).sort((a, b) => a.key.localeCompare(b.key));

      // Build sourcesScanned formatted for UI
      const sourcesScannedList = scanResults.map(r => ({
        id: r.id,
        name: r.name,
        url: r.webUrl || r.url,
        branch: r.branch,
        status: r.httpStatus || (r.status === 'ok' ? 200 : 500),
        flagsFound: r.flagsCount || r.flags?.length || 0,
      }));

      return res.json({
        success: true,
        scannedAt: new Date().toISOString(),
        totalSourcesScanned: runnerSources.length,
        successfulSources: scanResults.filter(r => r.status === 'ok').length,
        totalUniqueFlags: discoveredFlagsList.length,
        discoveredFlags: discoveredFlagsList,
        sourcesScanned: sourcesScannedList,
        runnerSources: scanResults,
      });
    } catch (err: any) {
      console.error('Runner scan API error:', err);
      return res.status(500).json({ error: 'Failed scanning runner repositories' });
    }
  });

  // Scan installed Proton compatibility tools on disk (both compatibilitytools.d and steamapps/common)
  app.get('/api/proton-runners/installed', (req, res) => {
    try {
      const homeDir = os.homedir();
      const possibleCompatPaths = [
        path.join(homeDir, '.local/share/Steam/compatibilitytools.d'),
        path.join(homeDir, '.steam/root/compatibilitytools.d'),
        path.join(homeDir, '.steam/steam/compatibilitytools.d'),
        path.join(homeDir, '.var/app/com.valvesoftware.Steam/.local/share/Steam/compatibilitytools.d'),
        '/home/deck/.local/share/Steam/compatibilitytools.d',
      ];

      const possibleSteamAppsPaths = [
        path.join(homeDir, '.local/share/Steam/steamapps'),
        path.join(homeDir, '.steam/steam/steamapps'),
        path.join(homeDir, '.steam/root/steamapps'),
        path.join(homeDir, '.var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps'),
        '/home/deck/.local/share/Steam/steamapps',
      ];

      const installedRunners: any[] = [];
      const searchedDirs: string[] = [];

      // 1. Scan custom compatibility tools
      for (const compatDir of possibleCompatPaths) {
        if (fs.existsSync(compatDir)) {
          searchedDirs.push(compatDir);
          try {
            const items = fs.readdirSync(compatDir, { withFileTypes: true });
            for (const item of items) {
              if (item.isDirectory()) {
                const fullPath = path.join(compatDir, item.name);
                let displayTitle = item.name;

                const vdfPath = path.join(fullPath, 'compatibilitytool.vdf');
                if (fs.existsSync(vdfPath)) {
                  try {
                    const content = fs.readFileSync(vdfPath, 'utf-8');
                    const match = content.match(/"display_name"\s*"([^"]+)"/i);
                    if (match) {
                      displayTitle = match[1];
                    }
                  } catch {}
                }

                let totalSizeBytes = getDirectorySizeBytes(fullPath);
                const stat = fs.statSync(fullPath);

                if (!installedRunners.some(r => r.displayTitle.toLowerCase() === displayTitle.toLowerCase())) {
                  installedRunners.push({
                    folderName: item.name,
                    displayTitle,
                    fullPath,
                    modifiedTime: stat.mtime,
                    approxSizeMb: Math.round(totalSizeBytes / (1024 * 1024)),
                    approxSizeFormatted: formatBytesReadable(totalSizeBytes),
                    source: 'compatibilitytools.d',
                  });
                }
              }
            }
          } catch (err) {
            console.warn(`Error scanning compat dir ${compatDir}:`, err);
          }
        }
      }

      // 2. Scan steamapps/common for official Proton versions
      for (const steamAppsDir of possibleSteamAppsPaths) {
        const commonDir = path.join(steamAppsDir, 'common');
        if (fs.existsSync(commonDir)) {
          searchedDirs.push(commonDir);
          try {
            const items = fs.readdirSync(commonDir, { withFileTypes: true });
            for (const item of items) {
              if (item.isDirectory() && item.name.toLowerCase().startsWith('proton')) {
                const fullPath = path.join(commonDir, item.name);
                let displayTitle = item.name.replace(/^Proton\s*-\s*/i, 'Proton ');
                const stat = fs.statSync(fullPath);

                if (!installedRunners.some(r => r.displayTitle.toLowerCase() === displayTitle.toLowerCase())) {
                  installedRunners.push({
                    folderName: item.name,
                    displayTitle,
                    fullPath,
                    modifiedTime: stat.mtime,
                    approxSizeMb: 1400,
                    source: 'steamapps/common',
                  });
                }
              }
            }
          } catch (err) {
            console.warn(`Error scanning common dir ${commonDir}:`, err);
          }
        }
      }

      return res.json({
        success: true,
        count: installedRunners.length,
        installedRunners,
        searchedDirs,
      });
    } catch (err) {
      console.error('List installed proton runners error:', err);
      return res.status(500).json({ error: 'Failed scanning installed Proton tools' });
    }
  });

  // Ensure newly extracted runners have compatibilitytool.vdf and executable proton wrappers
  function ensureCompatToolSetup(targetCompatDir: string) {
    try {
      if (!fs.existsSync(targetCompatDir)) return;
      const entries = fs.readdirSync(targetCompatDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirPath = path.join(targetCompatDir, entry.name);
        const vdfPath = path.join(dirPath, 'compatibilitytool.vdf');

        // 1. Ensure compatibilitytool.vdf exists so Steam registers the custom tool
        if (!fs.existsSync(vdfPath)) {
          const rawName = entry.name;
          const cleanTitle = rawName
            .replace(/^proton-/i, 'Proton ')
            .replace(/-/g, ' ')
            .replace(/\b(x86_64|amd64|wow64)\b/gi, '($1)')
            .trim();
          const displayName = rawName.toLowerCase().includes('kron4ek')
            ? `Kron4ek ${cleanTitle}`
            : (cleanTitle.toLowerCase().startsWith('proton') ? cleanTitle : `Proton ${cleanTitle}`);

          const vdfContent = `"compatibilitytools"
{
  "compat_tools"
  {
    "${entry.name}"
    {
      "gameid" "0"
      "display_name" "${displayName}"
      "compatmanager_layer_name" "proton"
      "from_oslist" "linux"
      "to_oslist" "windows"
    }
  }
}
`;
          fs.writeFileSync(vdfPath, vdfContent, 'utf-8');
        }

        // 2. Ensure executable "proton" binary / script exists
        const protonBin = path.join(dirPath, 'proton');
        const stlBin = path.join(dirPath, 'steamtinkerlaunch');
        if (!fs.existsSync(protonBin) && !fs.existsSync(stlBin)) {
          const wine64 = path.join(dirPath, 'bin', 'wine64');
          const wine = path.join(dirPath, 'bin', 'wine');
          if (fs.existsSync(wine64) || fs.existsSync(wine)) {
            const wrapperScript = `#!/bin/bash
# Proton runner wrapper script for Steam Play
CURRENT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export WINEPREFIX="\${STEAM_COMPAT_DATA_PATH:-\$HOME/.wine}/pfx"
if [ -x "$CURRENT_DIR/bin/wine64" ]; then
  exec "$CURRENT_DIR/bin/wine64" "$@"
elif [ -x "$CURRENT_DIR/bin/wine" ]; then
  exec "$CURRENT_DIR/bin/wine" "$@"
else
  exec wine "$@"
fi
`;
            fs.writeFileSync(protonBin, wrapperScript, { encoding: 'utf-8', mode: 0o755 });
          }
        }
      }
    } catch (e) {
      console.warn('ensureCompatToolSetup error:', e);
    }
  }

  function hasCliCommand(cmd: string): boolean {
    try {
      const res = child_process.spawnSync('which', [cmd], { stdio: 'ignore' });
      return res.status === 0;
    } catch {
      return false;
    }
  }

  function runCommandSpawn(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = child_process.spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
        }
      });
    });
  }

  function extractTarViaStream(
    createDecompressedStream: () => {
      stream: NodeJS.ReadableStream;
      waitForSource?: Promise<void>;
      cleanup?: () => void;
    },
    targetDir: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const tarProc = child_process.spawn('tar', ['-xf', '-', '-C', targetDir], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });

      let tarStderr = '';
      let settled = false;
      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        try { tarProc.stdin.destroy(); } catch {}
        try { tarProc.kill(); } catch {}
        try { source.cleanup?.(); } catch {}
        reject(err);
      };

      tarProc.stderr.on('data', (chunk) => {
        tarStderr += chunk.toString();
      });

      tarProc.on('error', (err) => finishError(err));
      tarProc.stdin.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE') {
          finishError(err);
        }
      });

      const source = createDecompressedStream();
      source.stream.on('error', (err) => finishError(err));
      source.stream.pipe(tarProc.stdin);

      tarProc.on('close', async (code) => {
        if (settled) return;
        try {
          if (source.waitForSource) {
            await source.waitForSource;
          }
          if (code === 0) {
            settled = true;
            resolve();
          } else {
            finishError(new Error(tarStderr.trim() || `tar exited with code ${code}`));
          }
        } catch (srcErr: any) {
          finishError(srcErr instanceof Error ? srcErr : new Error(String(srcErr)));
        }
      });
    });
  }

  function extractWithPythonStream(moduleName: 'lzma' | 'bz2', archivePath: string, targetDir: string): Promise<void> {
    const pyScript = `import ${moduleName}, sys, shutil\nwith ${moduleName}.open(sys.argv[1], 'rb') as f:\n    shutil.copyfileobj(f, sys.stdout.buffer, 1024 * 1024)\n`;
    return extractTarViaStream(() => {
      const pyProc = child_process.spawn('python3', ['-c', pyScript, archivePath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let pyStderr = '';
      pyProc.stderr.on('data', (chunk) => {
        pyStderr += chunk.toString();
      });
      const waitForSource = new Promise<void>((resolve, reject) => {
        pyProc.on('error', (err) => reject(err));
        pyProc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(pyStderr.trim() || `python3 ${moduleName} decompression exited with code ${code}`));
        });
      });
      return {
        stream: pyProc.stdout,
        waitForSource,
        cleanup: () => {
          try { pyProc.kill(); } catch {}
        },
      };
    }, targetDir);
  }

  async function extractCompatArchive(archivePath: string, fileName: string, targetDir: string): Promise<void> {
    const lower = fileName.toLowerCase();

    if (lower.endsWith('.zip')) {
      if (hasCliCommand('unzip')) {
        await runCommandSpawn('unzip', ['-o', archivePath, '-d', targetDir]);
        return;
      }
      if (hasCliCommand('python3')) {
        await runCommandSpawn('python3', ['-m', 'zipfile', '-e', archivePath, targetDir]);
        return;
      }
      throw new Error('Cannot extract .zip archive: neither unzip nor python3 is available.');
    }

    if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) {
      if (hasCliCommand('xz') || hasCliCommand('unxz')) {
        await runCommandSpawn('tar', ['-xf', archivePath, '-C', targetDir]);
        return;
      }
      if (hasCliCommand('python3')) {
        await extractWithPythonStream('lzma', archivePath, targetDir);
        return;
      }
      throw new Error('Cannot extract .tar.xz archive: xz utility and python3 lzma fallback are unavailable.');
    }

    if (lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) {
      if (hasCliCommand('zstd')) {
        await runCommandSpawn('tar', ['-xf', archivePath, '-C', targetDir]);
        return;
      }
      if (typeof (zlib as any).createZstdDecompress === 'function') {
        await extractTarViaStream(() => {
          const readStream = fs.createReadStream(archivePath);
          const zstdStream = (zlib as any).createZstdDecompress();
          readStream.on('error', (err) => zstdStream.destroy(err));
          return {
            stream: readStream.pipe(zstdStream),
            cleanup: () => {
              readStream.destroy();
              zstdStream.destroy();
            },
          };
        }, targetDir);
        return;
      }
      throw new Error('Cannot extract .tar.zst archive: zstd utility is not installed.');
    }

    if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) {
      if (hasCliCommand('bzip2') || hasCliCommand('lbzip2')) {
        await runCommandSpawn('tar', ['-xf', archivePath, '-C', targetDir]);
        return;
      }
      if (hasCliCommand('python3')) {
        await extractWithPythonStream('bz2', archivePath, targetDir);
        return;
      }
      throw new Error('Cannot extract .tar.bz2 archive: bzip2 utility and python3 bz2 fallback are unavailable.');
    }

    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      if (hasCliCommand('gzip')) {
        await runCommandSpawn('tar', ['-xf', archivePath, '-C', targetDir]);
        return;
      }
      await extractTarViaStream(() => {
        const readStream = fs.createReadStream(archivePath);
        const gunzipStream = zlib.createGunzip();
        readStream.on('error', (err) => gunzipStream.destroy(err));
        return {
          stream: readStream.pipe(gunzipStream),
          cleanup: () => {
            readStream.destroy();
            gunzipStream.destroy();
          },
        };
      }, targetDir);
      return;
    }

    await runCommandSpawn('tar', ['-xf', archivePath, '-C', targetDir]);
  }

  // Download and install a Proton runner archive into compatibilitytools.d (Legacy endpoint)
  app.post('/api/proton-runners/install', async (req, res) => {
    const { downloadUrl, fileName, runnerName } = req.body;
    if (!downloadUrl) {
      return res.status(400).json({ error: 'Missing downloadUrl parameter' });
    }
    if (
      String(downloadUrl).toLowerCase().split('?')[0].endsWith('.torrent') ||
      String(fileName || '').toLowerCase().endsWith('.torrent')
    ) {
      return res.status(400).json({
        error: 'Torrent (.torrent) files are not supported for downloading or installation. Please select a direct archive (.tar.gz, .tar.xz, .tar.zst).',
      });
    }

    const safeFileName = path.basename(String(fileName || `proton_runner_${Date.now()}.tar.gz`));
    const tempFilePath = path.join(os.tmpdir(), safeFileName);

    try {
      const homeDir = os.homedir();
      const targetCompatDir = path.join(homeDir, '.local/share/Steam/compatibilitytools.d');
      fs.mkdirSync(targetCompatDir, { recursive: true });

      const downloadRes = await fetch(downloadUrl, {
        headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
        redirect: 'follow',
      });

      if (!downloadRes.ok) {
        return res.status(500).json({ error: `Failed downloading release archive: HTTP ${downloadRes.status}` });
      }

      const buffer = Buffer.from(await downloadRes.arrayBuffer());
      if (buffer.length === 0) {
        return res.status(500).json({ error: 'Downloaded archive is empty.' });
      }
      fs.writeFileSync(tempFilePath, buffer);

      await extractCompatArchive(tempFilePath, safeFileName, targetCompatDir);
      ensureCompatToolSetup(targetCompatDir);

      return res.json({
        success: true,
        message: `Successfully installed ${runnerName || safeFileName} to ${targetCompatDir}! Please restart Steam to see it in your Game Properties > Compatibility dropdown.`,
        targetCompatDir,
      });
    } catch (err: any) {
      console.error('Install proton runner error:', err);
      return res.status(500).json({ error: `Extraction error: ${err.message || 'Failed downloading and extracting Proton runner'}` });
    } finally {
      try { fs.unlinkSync(tempFilePath); } catch {}
    }
  });

  // Real-time SSE progress stream endpoint for downloading & installing Proton releases
  app.get('/api/proton-runners/install-stream', async (req, res) => {
    const downloadUrl = req.query.downloadUrl as string;
    const fileName = req.query.fileName as string;
    const runnerName = req.query.runnerName as string;

    if (!downloadUrl) {
      return res.status(400).json({ error: 'Missing downloadUrl parameter' });
    }
    if (
      downloadUrl.toLowerCase().split('?')[0].endsWith('.torrent') ||
      (fileName || '').toLowerCase().endsWith('.torrent')
    ) {
      return res.status(400).json({
        error: 'Torrent (.torrent) files are not supported for downloading or installation.',
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    const sendProgress = (data: {
      percent: number;
      stage: 'connecting' | 'downloading' | 'decompressing' | 'installing' | 'completed' | 'error';
      message: string;
      downloadedMb?: string;
      totalMb?: string;
      error?: string;
    }) => {
      try {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch (err) {
        console.warn('Error writing SSE stream event:', err);
      }
    };

    const safeFileName = path.basename(fileName || `proton_runner_${Date.now()}.tar.gz`);
    const tempFilePath = path.join(os.tmpdir(), safeFileName);

    try {
      sendProgress({
        percent: 2,
        stage: 'connecting',
        message: `Connecting to release server for ${runnerName || 'archive'}...`,
      });

      const homeDir = os.homedir();
      const targetCompatDir = path.join(homeDir, '.local/share/Steam/compatibilitytools.d');
      fs.mkdirSync(targetCompatDir, { recursive: true });

      const downloadRes = await fetch(downloadUrl, {
        headers: { 'User-Agent': 'ProtonLaunchOptionsManager/1.0' },
        redirect: 'follow',
      });

      if (!downloadRes.ok || !downloadRes.body) {
        sendProgress({
          percent: 0,
          stage: 'error',
          message: `Failed downloading release archive: HTTP ${downloadRes.status}`,
          error: `HTTP ${downloadRes.status}`,
        });
        return res.end();
      }

      const contentLengthHeader = downloadRes.headers.get('content-length');
      const totalBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
      const totalMbStr = totalBytes > 0 ? formatBytesReadable(totalBytes) : undefined;

      sendProgress({
        percent: 5,
        stage: 'downloading',
        message: `Starting download: ${safeFileName} (${totalMbStr || 'Unknown size'})...`,
        totalMb: totalMbStr,
      });

      const fileStream = fs.createWriteStream(tempFilePath);
      const streamErrorPromise = new Promise<never>((_, reject) => {
        fileStream.on('error', (err) => reject(err));
      });
      const reader = downloadRes.body.getReader();

      let receivedBytes = 0;
      let lastReportTime = Date.now();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (!fileStream.write(value)) {
          await Promise.race([once(fileStream, 'drain'), streamErrorPromise]);
        }
        receivedBytes += value.length;

        const now = Date.now();
        if (now - lastReportTime > 150) {
          lastReportTime = now;
          const dlMb = formatBytesReadable(receivedBytes);
          let pct = 5;
          if (totalBytes > 0) {
            pct = Math.min(75, 5 + Math.round((receivedBytes / totalBytes) * 70));
          } else {
            pct = Math.min(75, 5 + Math.round(receivedBytes / (1024 * 1024)));
          }

          sendProgress({
            percent: pct,
            stage: 'downloading',
            message: `Downloading archive: ${dlMb} ${totalMbStr ? '/ ' + totalMbStr : ''} (${pct}%)`,
            downloadedMb: dlMb,
            totalMb: totalMbStr,
          });
        }
      }

      await new Promise<void>((resolve, reject) => {
        fileStream.end((err?: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });

      if (receivedBytes === 0 || (totalBytes > 0 && receivedBytes < totalBytes)) {
        throw new Error(`Incomplete download (${receivedBytes} of ${totalBytes || 'unknown'} bytes received).`);
      }

      const finalDlMb = (receivedBytes / (1024 * 1024)).toFixed(1);
      sendProgress({
        percent: 78,
        stage: 'decompressing',
        message: `Download complete (${finalDlMb} MB). Decompressing and verifying archive...`,
        downloadedMb: finalDlMb,
        totalMb: totalMbStr,
      });

      sendProgress({
        percent: 88,
        stage: 'installing',
        message: `Extracting and installing to Steam compatibility directory (${targetCompatDir})...`,
        downloadedMb: finalDlMb,
        totalMb: totalMbStr,
      });

      await extractCompatArchive(tempFilePath, safeFileName, targetCompatDir);
      ensureCompatToolSetup(targetCompatDir);

      sendProgress({
        percent: 100,
        stage: 'completed',
        message: `Successfully installed ${runnerName || safeFileName}! Steam compatibility tools updated.`,
        downloadedMb: finalDlMb,
        totalMb: totalMbStr,
      });
      return res.end();
    } catch (err: any) {
      console.error('Extraction / install stream error:', err);
      sendProgress({
        percent: 0,
        stage: 'error',
        message: `Extraction error: ${err.message || 'Unknown error'}`,
        error: err.message,
      });
      return res.end();
    } finally {
      try { fs.unlinkSync(tempFilePath); } catch {}
    }
  });

  // Delete/uninstall an installed Proton runner from compatibilitytools.d
  app.post('/api/proton-runners/uninstall', (req, res) => {
    const { fullPath, folderName } = req.body;
    try {
      if (!fullPath || !fullPath.includes('compatibilitytools.d')) {
        return res.status(400).json({ error: 'Invalid or unsafe folder path for uninstall' });
      }

      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        return res.json({
          success: true,
          message: `Successfully removed custom Proton runner "${folderName}" from disk.`,
        });
      } else {
        return res.status(404).json({ error: 'Path not found on system.' });
      }
    } catch (err) {
      console.error('Uninstall proton runner error:', err);
      return res.status(500).json({ error: 'Failed removing Proton runner from disk' });
    }
  });

  // Health check endpoint
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', server: 'Proton Launch Options Manager' });
  });

  // Vite development middleware or static production serving
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
