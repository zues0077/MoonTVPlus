
import { MUSIC_TYPE_SCALE } from '@/components/music/tokens';

import './music.css';

import MusicClient from './MusicClient';

/**
 * 音乐模块的三副字改用系统字体栈：原版在构建期从 Google Fonts 自托管，
 * 构建机无法稳定访问 fonts.googleapis.com，这里不再引入 next/font/google。
 * 变量名保留（值为空），className 拼接逻辑不动，字号标尺仍走 MUSIC_TYPE_SCALE。
 */
const musicDisplay = { variable: '' };
const musicBody = { variable: '' };
const musicMono = { variable: '' };

export default function MusicLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    // style 里的 --music-px 是全模块的排版标尺（见 tokens.ts 的 MUSIC_TYPE_SCALE）。
    // 铺在这层而不是页面上：抽屉是 MusicClient 的同级兄弟、不在页面里，铺在页面上
    // 它就取到空值，`calc(N*var(--music-px))` 整条失效、字号退回继承。
    <div
      style={MUSIC_TYPE_SCALE}
      className={`${musicDisplay.variable} ${musicBody.variable} ${musicMono.variable}`}
    >
      <MusicClient>{children}</MusicClient>
    </div>
  );
}
