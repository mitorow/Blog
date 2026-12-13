/**
 * MOV → MP4 の変換を、画面とは別のスレッド(Web Worker)で行う。
 *
 * 変換結果はメモリに溜めず、ブラウザ専用の保存領域(OPFS)に少しずつ書き出す。
 * スマホ(特に iPhone の Safari)は1つのタブで使えるメモリが少なく、
 * 長い動画をメモリに丸ごと持つとタブが落ちてしまうため。
 */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  type StreamTargetChunk,
} from 'mediabunny';

/** OPFS の中で、このツールが使うフォルダ(画面側がページを開いたときに掃除する) */
const STORAGE_DIR = 'mov-to-mp4';

export type WorkerRequest = { type: 'probe' | 'convert'; id: number; file: File };

export type WorkerMessage =
  | {
      type: 'info';
      id: number;
      videoCodec: string | null;
      width: number;
      height: number;
      duration: number;
      audioCodecs: (string | null)[];
      droppedAudio: number;
    }
  | { type: 'progress'; id: number; ratio: number }
  | { type: 'done'; id: number; file: Blob }
  | {
      type: 'error';
      id: number;
      reason: 'not-copyable' | 'no-space' | 'write-failed' | 'no-memory' | 'unreadable';
    };

const scope = self as unknown as Worker;
const post = (message: WorkerMessage) => scope.postMessage(message);

/**
 * OPFS に出力用のファイルを作り、書き込み口を返す。
 * 使えないブラウザでは null(そのときはメモリに書き出す)。
 */
async function openStorage(id: number) {
  if (typeof FileSystemFileHandle === 'undefined' || !('createSyncAccessHandle' in FileSystemFileHandle.prototype)) {
    return null;
  }

  let dir: FileSystemDirectoryHandle | undefined;
  let handle: FileSystemFileHandle | undefined;
  try {
    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle(STORAGE_DIR, { create: true });
    handle = await dir.getFileHandle(`${Date.now()}-${id}.mp4`, { create: true });

    // 古い Safari ではこのハンドルのメソッドが Promise を返すので、すべて await しておく
    const access = await handle.createSyncAccessHandle();
    let size = 0;

    return {
      writable: new WritableStream<StreamTargetChunk>({
        async write({ data, position }) {
          const written = await access.write(data, { at: position });
          if (written !== data.byteLength) throw new DOMException('', 'QuotaExceededError');
          size = Math.max(size, position + data.byteLength);
        },
      }),
      async finish() {
        await access.flush();
        await access.close();
        const file = await handle!.getFile();
        // 書いたはずの大きさと違えば、保存に失敗している
        if (file.size !== size) throw new WriteFailedError();
        return file;
      },
      async discard() {
        try {
          await access.close();
        } catch {
          // すでに閉じている
        }
        await dir!.removeEntry(handle!.name).catch(() => {});
      },
    };
  } catch {
    // 作りかけのファイルを残さない(このときはメモリに書き出す)
    if (dir && handle) await dir.removeEntry(handle.name).catch(() => {});
    return null;
  }
}

/** 書き出したはずのファイルが壊れていたとき */
class WriteFailedError extends Error {}

async function run({ type, id, file }: WorkerRequest) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const storage = type === 'convert' ? await openStorage(id) : null;
  // 失敗したときに、どの段階だったかで理由を見分ける
  let started = false;

  try {
    const target = storage
      ? // 4MB ずつまとめて書く(メモリに持つのはこの数個分だけ)
        new StreamTarget(storage.writable, { chunked: true, chunkSize: 4 * 2 ** 20 })
      : new BufferTarget();
    const output = new Output({
      // 先頭に目次(moov)の場所を空けておき、最後に埋める。
      // Web で再生しやすい形(ファストスタート)にしつつ、順番に書き出せる
      format: new Mp4OutputFormat({ fastStart: 'reserve' }),
      target,
    });

    // copy.mode: 'forced' … 中身をそのままコピーできないトラックは、再エンコードせずに除外する
    const conversion = await Conversion.init({
      input,
      output,
      copy: { mode: 'forced' },
      showWarnings: false,
    });

    const video = conversion.utilizedTracks.find((t) => t.isVideoTrack());
    if (!conversion.isValid || !video?.isVideoTrack()) {
      post({ type: 'error', id, reason: 'not-copyable' });
      return;
    }

    if (type === 'probe') {
      const audios = conversion.utilizedTracks.filter((t) => t.isAudioTrack());
      post({
        type: 'info',
        id,
        videoCodec: await video.getCodec(),
        // 回転を反映した、見た目どおりの縦横
        width: await video.getDisplayWidth(),
        height: await video.getDisplayHeight(),
        duration: await input.computeDuration(),
        audioCodecs: await Promise.all(audios.map((t) => t.getCodec())),
        droppedAudio: conversion.discardedTracks.filter((d) => d.track.isAudioTrack()).length,
      });
      return;
    }

    let percent = -1;
    conversion.onProgress = (ratio) => {
      // 画面への通知は 1% 刻みで十分
      if (Math.floor(ratio * 100) === percent) return;
      percent = Math.floor(ratio * 100);
      post({ type: 'progress', id, ratio });
    };
    started = true;
    await conversion.execute();

    const result = storage
      ? await storage.finish()
      : new Blob([(target as BufferTarget).buffer!], { type: 'video/mp4' });
    post({ type: 'done', id, file: result });
  } catch (error) {
    console.error(error);
    await storage?.discard();
    const name = error instanceof Error ? error.name : '';
    post({
      type: 'error',
      id,
      reason:
        name === 'QuotaExceededError'
          ? 'no-space'
          : error instanceof WriteFailedError
            ? 'write-failed'
            : // 読み込めたのに変換の途中で止まった。メモリに書き出していたなら、まず容量オーバー
              started && !storage
              ? 'no-memory'
              : 'unreadable',
    });
  } finally {
    input.dispose();
  }
}

// 重いので1本ずつ順番に処理する
let queue = Promise.resolve();
scope.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  queue = queue.then(() => run(data));
};
