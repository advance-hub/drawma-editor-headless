/** 隐藏正文时暂停原生媒体，保留本地播放进度。 */
export function suspendMedia(container: HTMLElement) {
  for (const media of container.querySelectorAll<HTMLMediaElement>('audio,video')) {
    if (!media.paused) media.pause()
  }
}
