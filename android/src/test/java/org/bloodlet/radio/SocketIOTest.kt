package org.bloodlet.radio

import java.net.InetAddress
import java.net.ServerSocket
import org.junit.Assert.*
import org.junit.Test

class SocketIOTest {
    @Test fun onlyInterruptedTransfersCanReuseTheLiveGrant() {
        val wire = SocketIO()
        val loopback = InetAddress.getLoopbackAddress()
        ServerSocket(0, 1, loopback).use { server ->
            try {
                assertTrue(wire.open(checkNotNull(loopback.hostAddress), server.localPort, false, 2000))
                server.accept().use { it.getOutputStream().write(1) }
                val bytes = ByteArray(1)
                assertEquals(1, wire.read(bytes, 1, 2000))
                assertFalse(wire.transportFailure(0)) // parser failure without a socket error
                assertEquals(0, wire.read(bytes, 1, 2000))
                assertTrue(wire.transportFailure(0)) // unexpected EOF
                for (result in listOf(-401, -403, -429, -502, 4003, 1)) assertFalse(wire.transportFailure(result))
                wire.cancel()
                assertFalse(wire.transportFailure(0))
            } finally { wire.close() }
        }
    }
}
