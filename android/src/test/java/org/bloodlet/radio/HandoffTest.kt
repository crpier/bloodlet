package org.bloodlet.radio

import org.bloodlet.radio.Handoff.Hint
import org.junit.Assert.*
import org.junit.Test

class HandoffTest {
    private val route = Handoff()
    private val wifi = Handoff.VPN or Handoff.WIFI or Handoff.VALIDATED
    private val mobile = Handoff.VPN or Handoff.CELL or Handoff.VALIDATED

    @Test fun firstCapabilitiesAreBaselineEvenAfterDefaultReplacement() {
        assertEquals(Hint.NONE, route.change(wifi, 100))
        assertEquals(Hint.NONE, route.change(wifi, 110))
        route.reset()
        assertEquals(Hint.NONE, route.change(mobile, 120))
    }

    @Test fun vpnSwitchRefreshesFeedsOnceThroughOverlappingTransports() {
        route.change(wifi, 100)
        assertEquals(Hint.TRANSPORT, route.change(wifi or mobile, 200))
        assertEquals(Hint.RECOVER, route.change(mobile, 250))
        assertEquals(Hint.NONE, route.change(mobile, 260))
        assertEquals(Hint.TRANSPORT, route.change(wifi, 4000))
    }

    @Test fun onlyRecoveryWakesBackoffAndPrivateNetworksNeedNotValidate() {
        route.change(wifi, 0)
        val privateWifi = Handoff.VPN or Handoff.WIFI
        assertEquals(Hint.CHECK, route.change(privateWifi, 1))
        assertEquals(Hint.CHECK, route.change(privateWifi or Handoff.SUSPENDED, 2))
        assertEquals(Hint.RECOVER, route.change(privateWifi, 3))
        assertEquals(Hint.RECOVER, route.change(wifi, 4))
        assertEquals(Hint.TRANSPORT, route.change(Handoff.ETHERNET, 5))
    }

    @Test fun flappingValidationDoesNotContinuouslyResetTheGrantDeadline() {
        val probe = Handoff.Probe(0, 0)
        assertFalse(route.restartIfStale(probe, 1, 2000))
        assertTrue(route.restartIfStale(probe, 0, 2100))
        assertFalse(route.restartIfStale(probe, 0, 4200))
        assertTrue(route.restartIfStale(probe, 0, 9200))
        route.reset()
        assertTrue(route.restartIfStale(probe, 0, 12000))
    }

    @Test fun progressSparesHealthyStreamsAndFullRingsGetTimeToRefill() {
        val full = Handoff.Probe(7, 5000)
        assertTrue(full.delayMs > 3000 && full.delayMs < 5000)
        assertFalse(full.stale(8))
        assertTrue(full.stale(7))
        val low = Handoff.Probe(7, 50)
        assertTrue(low.delayMs in 1..1000L)
        val joining = Handoff.Probe(0, 0)
        assertTrue(joining.delayMs > low.delayMs)
        assertFalse(joining.stale(1))
    }
}
