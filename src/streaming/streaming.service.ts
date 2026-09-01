import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import ffmpeg from 'fluent-ffmpeg';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChildProcess } from 'child_process';

// Assurez-vous que ffmpeg et ffprobe sont disponibles dans le PATH de l'environnement d'exécution.
// Dans un conteneur Docker Alpine, ils sont généralement dans le PATH par défaut après installation.
// Si vous exécutez localement, assurez-vous que les chemins sont corrects pour votre système.
// ffmpeg.setFfmpegPath('/opt/homebrew/bin/ffmpeg'); // Exemple pour macOS avec Homebrew
// ffmpeg.setFfprobePath('/opt/homebrew/bin/ffprobe'); // Exemple pour macOS avec Homebrew

interface FfprobeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  bit_rate?: number;
  tags?: {
    language?: string;
    [key: string]: any;
  };
  [key: string]: any;
}

interface FfprobeData {
  streams: FfprobeStream[];
  format?: any;
  chapters?: any[];
}

@Injectable()
export class StreamingService implements OnModuleDestroy {
  private readonly logger = new Logger(StreamingService.name);
  private readonly HLS_TEMP_DIR: string;
  private readonly CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // Nettoyage toutes les 5 minutes
  private readonly SESSION_TIMEOUT_MS = 60 * 60 * 1000; // Une session expire après 1 heure d'inactivité
  private cleanupTimer: NodeJS.Timeout | null = null;
  private activeFfmpegProcesses: Map<string, ChildProcess> = new Map();

  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {
    this.HLS_TEMP_DIR =
      this.configService.get<string>('HLS_TEMP_DIR') ||
      (fs.existsSync('/app')
        ? '/app/hls_temp'
        : path.join(os.tmpdir(), 'prostream_hls'));

    // Assurez-vous que le répertoire temporaire existe
    if (!fs.existsSync(this.HLS_TEMP_DIR)) {
      fs.mkdirSync(this.HLS_TEMP_DIR, { recursive: true });
    }
    this.startCleanupTimer();
  }

  onModuleDestroy() {
    this.stopCleanupTimer();
    this.cleanupAllSessions(); // Nettoyer toutes les sessions à l'arrêt de l'application
  }

  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(() => {
      this.logger.log('Exécution du nettoyage des sessions HLS inactives...');
      this.cleanupInactiveSessions();
    }, this.CLEANUP_INTERVAL_MS);
  }

  private stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private cleanupInactiveSessions(): void {
    const now = Date.now();
    fs.readdir(this.HLS_TEMP_DIR, { withFileTypes: true }, (err, entries) => {
      if (err) {
        this.logger.error(
          `Erreur lors de la lecture du répertoire temporaire HLS: ${err.message}`,
        );
        return;
      }

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const sessionDir = path.join(this.HLS_TEMP_DIR, entry.name);
          try {
            const stats = fs.statSync(sessionDir);
            // Supprimer si le répertoire n'a pas été modifié depuis SESSION_TIMEOUT_MS
            if (now - stats.mtimeMs > this.SESSION_TIMEOUT_MS) {
              this.cleanupSession(entry.name);
            }
          } catch (statErr) {
            this.logger.warn(
              `Impossible de statuer le répertoire ${sessionDir}: ${statErr.message}`,
            );
          }
        }
      }
    });
  }

  private cleanupAllSessions(): void {
    this.logger.log(
      "Nettoyage de toutes les sessions HLS à l'arrêt de l'application.",
    );
    fs.readdir(this.HLS_TEMP_DIR, { withFileTypes: true }, (err, entries) => {
      if (err) {
        this.logger.error(
          `Erreur lors de la lecture du répertoire temporaire HLS pour le nettoyage global: ${err.message}`,
        );
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          this.cleanupSession(entry.name);
        }
      }
    });
  }

  private async probeStream(url: string): Promise<FfprobeData> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(url, (err, metadata) => {
        if (err) {
          return reject(new Error(`FFprobe error: ${err.message}`));
        }
        resolve(metadata as unknown as FfprobeData);
      });
    });
  }

  async startHlsStream(mkvUrl: string, startTime?: number): Promise<string> {
    this.logger.log(
      `Démarrage de la préparation HLS pour l'URL : ${mkvUrl} (start: ${startTime || 0}s)`,
    );

    const { v4: uuidv4 } = await import('uuid');
    const sessionId = uuidv4();
    const sessionDir = path.join(this.HLS_TEMP_DIR, sessionId);
    const masterPlaylistPath = path.join(sessionDir, 'master.m3u8');

    try {
      // Créer le répertoire de session
      fs.mkdirSync(sessionDir, { recursive: true });

      const metadata = await this.probeStream(mkvUrl);
      const videoStream: FfprobeStream | undefined = metadata.streams.find(
        (s) => s.codec_type === 'video',
      );
      const audioStreams: FfprobeStream[] = metadata.streams.filter(
        (s) => s.codec_type === 'audio',
      );
      const subtitleStreams: FfprobeStream[] = metadata.streams.filter(
        (s) => s.codec_type === 'subtitle',
      );

      if (!videoStream) {
        throw new Error('Aucune piste vidéo trouvée dans le fichier MKV.');
      }

      this.logger.log(
        `Piste vidéo trouvée: ${videoStream.codec_name}, ${videoStream.width}x${videoStream.height}, bitrate: ${videoStream.bit_rate || 'N/A'}`,
      );
      this.logger.log(
        `Nombre de pistes audio trouvées: ${audioStreams.length}`,
      );
      this.logger.log(
        `Nombre de pistes de sous-titres trouvées: ${subtitleStreams.length}`,
      );

      const videoDir = path.join(sessionDir, 'video');
      fs.mkdirSync(videoDir, { recursive: true });
      const videoPlaylistName = 'video.m3u8';
      const videoSegmentPath = path.join(videoDir, 'segment%03d.m4s');
      const videoPlaylistPath = path.join(videoDir, videoPlaylistName);

      // 1. Démarrer la conversion vidéo en arrière-plan
      this.startVideoConversion(
        mkvUrl,
        videoStream.index,
        videoPlaylistPath,
        videoSegmentPath,
        sessionId,
        startTime,
      );

      // 2. Démarrer la conversion audio en arrière-plan
      const audioPlaylistPaths: { lang: string; path: string }[] = [];
      for (const [index, audio] of audioStreams.entries()) {
        const audioDir = path.join(sessionDir, `audio_${index}`);
        fs.mkdirSync(audioDir, { recursive: true });
        const audioPlaylistName = `audio_${audio.tags?.language || `und`}_${index}.m3u8`;
        const audioSegmentPath = path.join(audioDir, 'segment%03d.m4s');
        const audioPlaylistPath = path.join(audioDir, audioPlaylistName);

        this.startAudioConversion(
          mkvUrl,
          audio.index,
          audioPlaylistPath,
          audioSegmentPath,
          sessionId,
          index,
          startTime,
        );

        audioPlaylistPaths.push({
          lang: audio.tags?.language || `und`,
          path: `audio_${index}/${audioPlaylistName}`,
        });
      }

      // 2.5 Extraire les sous-titres
      const subtitlePaths: { lang: string; path: string; label: string }[] = [];
      for (const [index, sub] of subtitleStreams.entries()) {
        const subDir = path.join(sessionDir, `sub_${index}`);
        fs.mkdirSync(subDir, { recursive: true });
        const subFileName = `sub_${sub.tags?.language || `und`}_${index}.vtt`;
        const subFilePath = path.join(subDir, subFileName);

        this.extractSubtitle(mkvUrl, sub.index, subFilePath, sessionId, index);

        subtitlePaths.push({
          lang: sub.tags?.language || `und`,
          label: sub.tags?.title || `Subtitle ${index + 1}`,
          path: `sub_${index}/${subFileName}`,
        });
      }

      // 3. Attendre que les fichiers playlists soient créés (timeout 60s)
      this.logger.log('Attente de la création des fichiers playlists...');
      await this.waitForFile(videoPlaylistPath, 60000);
      for (const audio of audioPlaylistPaths) {
        const fullAudioPath = path.join(sessionDir, audio.path);
        await this.waitForFile(fullAudioPath, 60000);
      }

      // 4. Créer le master playlist manuellement
      let masterPlaylistContent = '#EXTM3U\n#EXT-X-VERSION:6\n';

      // Ajouter les pistes audio
      audioPlaylistPaths.forEach((audio, index) => {
        masterPlaylistContent += `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${audio.lang}",DEFAULT=${index === 0 ? 'YES' : 'NO'},AUTOSELECT=YES,LANGUAGE="${audio.lang}",URI="${audio.path}"\n`;
      });

      // Ajouter les pistes de sous-titres
      subtitlePaths.forEach((sub) => {
        masterPlaylistContent += `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${sub.label}",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,LANGUAGE="${sub.lang}",URI="${sub.path}"\n`;
      });

      // Ajouter la piste vidéo avec référence aux groupes audio et subs
      masterPlaylistContent += `#EXT-X-STREAM-INF:BANDWIDTH=${
        (videoStream.bit_rate as number) || 1000000
      },RESOLUTION=${videoStream.width}x${videoStream.height},CODECS="avc1.64001f,mp4a.40.2"${audioPlaylistPaths.length > 0 ? ',AUDIO="audio"' : ''}${subtitlePaths.length > 0 ? ',SUBTITLES="subs"' : ''}\n`;
      masterPlaylistContent += `video/${videoPlaylistName}\n`;

      fs.writeFileSync(masterPlaylistPath, masterPlaylistContent);
      this.logger.log(`Master playlist créé pour la session ${sessionId}.`);

      return sessionId;
    } catch (error) {
      this.logger.error(
        `Erreur lors de la préparation du streaming HLS pour l'URL ${mkvUrl}: ${error.message}`,
      );
      this.cleanupSession(sessionId); // Nettoyer en cas d'erreur
      throw error;
    }
  }

  private startVideoConversion(
    mkvUrl: string,
    streamIndex: number,
    playlistPath: string,
    segmentPath: string,
    sessionId: string,
    startTime?: number,
  ) {
    const ffmpegCommand = ffmpeg(mkvUrl);

    if (startTime) {
      ffmpegCommand.seekInput(startTime);
    }

    ffmpegCommand
      .outputOptions([
        '-map',
        `0:${streamIndex}`,
        '-c:v',
        'copy', // Copier la vidéo sans ré-encodage
        '-f',
        'hls',
        '-hls_time',
        '2', // Segments de 2 secondes pour démarrage rapide
        '-hls_list_size',
        '0',
        '-hls_segment_type',
        'fmp4',
        '-hls_flags',
        'independent_segments',
        '-hls_playlist_type',
        'event',
        '-hls_segment_filename',
        segmentPath,
        // Optimisations pour démarrage rapide
        '-movflags',
        '+faststart+frag_keyframe',
        '-frag_duration',
        '2000000', // 2 secondes en microsecondes
        '-min_frag_duration',
        '2000000',
        '-g',
        '48', // Keyframe toutes les 2 secondes (24fps * 2)
        '-sc_threshold',
        '0', // Désactiver la détection de changement de scène
      ])
      .output(playlistPath)
      .on('start', (commandLine) => {
        this.logger.log(`FFmpeg vidéo démarré : ${commandLine}`);
        this.activeFfmpegProcesses.set(
          `video-${sessionId}`,
          ffmpegCommand.ffmpegProc as ChildProcess,
        );
      })
      .on('error', (err, stdout, stderr) => {
        // Ignorer l'erreur si la session a déjà été nettoyée (ex: arrêt manuel)
        if (!fs.existsSync(path.dirname(playlistPath))) return;

        this.logger.error(
          `Erreur FFmpeg vidéo pour ${sessionId}: ${err.message}`,
        );
        if (stderr) this.logger.error(`FFmpeg stderr: ${stderr}`);

        // Tentative de redémarrage si ce n'est pas un arrêt manuel
        this.activeFfmpegProcesses.delete(`video-${sessionId}`);
        // On ne nettoie pas la session immédiatement pour laisser une chance au retry ou au debug
      })
      .on('end', () => {
        this.logger.log(`FFmpeg vidéo terminé pour ${sessionId}.`);
        this.activeFfmpegProcesses.delete(`video-${sessionId}`);
      })
      .run();
  }

  private extractSubtitle(
    mkvUrl: string,
    streamIndex: number,
    outputPath: string,
    sessionId: string,
    subIndex: number,
  ) {
    const ffmpegCommand = ffmpeg(mkvUrl);

    ffmpegCommand
      .outputOptions(['-map', `0:${streamIndex}`, '-f', 'webvtt'])
      .output(outputPath)
      .on('start', (commandLine) => {
        this.logger.log(
          `Extraction sous-titre ${subIndex} démarrée : ${commandLine}`,
        );
        this.activeFfmpegProcesses.set(
          `sub-${sessionId}-${subIndex}`,
          ffmpegCommand.ffmpegProc as ChildProcess,
        );
      })
      .on('error', (err) => {
        if (!fs.existsSync(path.dirname(outputPath))) return;
        this.logger.error(
          `Erreur extraction sous-titre ${subIndex}: ${err.message}`,
        );
        this.activeFfmpegProcesses.delete(`sub-${sessionId}-${subIndex}`);
      })
      .on('end', () => {
        this.logger.log(`Extraction sous-titre ${subIndex} terminée.`);
        this.activeFfmpegProcesses.delete(`sub-${sessionId}-${subIndex}`);
      })
      .run();
  }

  private startAudioConversion(
    mkvUrl: string,
    streamIndex: number,
    playlistPath: string,
    segmentPath: string,
    sessionId: string,
    audioIndex: number,
    startTime?: number,
  ) {
    const ffmpegCommand = ffmpeg(mkvUrl);

    if (startTime) {
      ffmpegCommand.seekInput(startTime);
    }

    ffmpegCommand
      .outputOptions([
        '-map',
        `0:${streamIndex}`,
        '-c:a',
        'aac', // Encoder l'audio en AAC
        '-f',
        'hls',
        '-hls_time',
        '2', // Segments de 2 secondes pour démarrage rapide
        '-hls_list_size',
        '0',
        '-hls_segment_type',
        'fmp4',
        '-hls_flags',
        'independent_segments',
        '-hls_playlist_type',
        'event',
        '-hls_segment_filename',
        segmentPath,
        // Optimisations pour démarrage rapide
        '-movflags',
        '+faststart+frag_keyframe',
        '-frag_duration',
        '2000000', // 2 secondes en microsecondes
        '-min_frag_duration',
        '2000000',
      ])
      .output(playlistPath)
      .on('start', (commandLine) => {
        this.logger.log(`FFmpeg audio ${audioIndex} démarré : ${commandLine}`);
        this.activeFfmpegProcesses.set(
          `audio-${sessionId}-${audioIndex}`,
          ffmpegCommand.ffmpegProc as ChildProcess,
        );
      })
      .on('error', (err, stdout, stderr) => {
        // Ignorer l'erreur si la session a déjà été nettoyée
        if (!fs.existsSync(path.dirname(playlistPath))) return;

        this.logger.error(
          `Erreur FFmpeg audio ${audioIndex} pour ${sessionId}: ${err.message}`,
        );
        if (stderr) this.logger.error(`FFmpeg stderr: ${stderr}`);
        this.activeFfmpegProcesses.delete(`audio-${sessionId}-${audioIndex}`);
      })
      .on('end', () => {
        this.logger.log(
          `FFmpeg audio ${audioIndex} terminé pour ${sessionId}.`,
        );
        this.activeFfmpegProcesses.delete(`audio-${sessionId}-${audioIndex}`);
      })
      .run();
  }

  private async waitForFile(
    filePath: string,
    timeoutMs: number = 10000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fs.existsSync(filePath)) {
        // Attendre un tout petit peu pour s'assurer que le fichier n'est pas vide
        const stats = fs.statSync(filePath);
        if (stats.size > 0) {
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timeout waiting for file: ${filePath}`);
  }

  getHlsTempDir(): string {
    return this.HLS_TEMP_DIR;
  }

  // Méthode pour nettoyer les fichiers d'une session HLS
  cleanupSession(sessionId: string): void {
    const sessionDir = path.join(this.HLS_TEMP_DIR, sessionId);
    if (fs.existsSync(sessionDir)) {
      this.logger.log(`Nettoyage de la session HLS : ${sessionId}`);
      // Arrêter les processus FFmpeg associés à cette session
      this.stopFfmpegProcess(`video-${sessionId}`);
      for (const key of this.activeFfmpegProcesses.keys()) {
        if (
          key.startsWith(`audio-${sessionId}`) ||
          key.startsWith(`sub-${sessionId}`)
        ) {
          this.stopFfmpegProcess(key);
        }
      }
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  }

  private stopFfmpegProcess(key: string): void {
    const process = this.activeFfmpegProcesses.get(key);
    if (process) {
      process.kill('SIGKILL'); // Arrêter le processus FFmpeg
      this.activeFfmpegProcesses.delete(key);
      this.logger.log(`Processus FFmpeg ${key} arrêté.`);
    }
  }

  stopHlsStream(sessionId: string): void {
    this.cleanupSession(sessionId);
  }
}
