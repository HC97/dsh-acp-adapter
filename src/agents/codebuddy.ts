/** Handshake identity also covers manually configured generic profiles. */
export function isCodeBuddyPeer(agentName: string | undefined): boolean {
  return agentName === 'codebuddy-code'
}
