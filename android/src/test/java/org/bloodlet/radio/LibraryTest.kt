package org.bloodlet.radio

import org.junit.Assert.*
import org.junit.Test

class LibraryTest {
    private val a = "https://a.example"
    private val b = "https://b.example"

    @Test fun legacyGuestAndLoginMigrateWithoutOpeningTheRecord() {
        for (ciphertext in listOf(null, "sealed")) {
            val book = Library.read(null, a, ciphertext, ciphertext == null, "east")
            val restored = Library.read(book.encode(), b, "ignored", false, "west")
            assertEquals(a, restored.preferred)
            val account = restored.accounts.single()
            assertEquals(ciphertext, account.login)
            assertEquals(ciphertext == null, account.guest)
            assertEquals("east", account.last)
        }
        assertTrue(Library.read(null, a, null, false, "north").accounts.isEmpty())
    }

    @Test fun arrivalOrderDoesNotChangeDisplayOrEndpointIdentity() {
        val first = Account(a, "one", false)
        val second = Account(b, "two", false)
        val book = Library()
        book.accounts.addAll(listOf(first, second))
        second.endpoint = Endpoint(b, "temporary-secret".toByteArray())
        second.stations = listOf(Station("north", "North"))
        val before = book.channels().single()
        first.stations = listOf(Station("south", "South"), Station("north", "North"))
        first.endpoint = Endpoint(a)
        val rows = book.channels()
        assertEquals(listOf("South", "North · a.example", "North · b.example"), rows.map { it.label })
        assertSame(before.endpoint, rows.last().endpoint)
        assertNotSame(rows[1].endpoint, before.endpoint)
        assertFalse(book.encode().contains("temporary-secret"))
        assertFalse(book.encode().contains("South"))
    }

    @Test fun temporaryAccountsAndSignOutDoNotEraseTheOtherLogin() {
        val book = Library.read(null, a, "one", false, "north")
        book.accounts.add(Account(b, null, false))
        assertEquals(1, Library.read(book.encode(), "", null, false, "").accounts.size)
        book.accounts.last().login = "two"
        book.remove(book.accounts.first())
        val restored = Library.read(book.encode(), "", null, false, "")
        assertEquals("two", restored.accounts.single().login)
        assertEquals("", restored.preferred)
    }
}
