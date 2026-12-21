// Re-exports the REAL useClientFlow and publishes its latest return value for the test driver.
import { useClientFlow as realUseClientFlow } from '../../../src/hooks/useClientFlow'

export function useClientFlow(profileId: string, profileName: string) {
  const flow = realUseClientFlow(profileId, profileName)
  ;(window as unknown as { __flow: typeof flow }).__flow = flow
  return flow
}
