/** Lets the page handle clicks and repaint. Unlike a timeout, it isn't slowed down in background tabs. */
export function yieldToPage (): Promise<void> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
