package org.bloodlet.radio

import android.content.SharedPreferences
import java.util.concurrent.Executors

// Main-looper ownership. Reserve order before parallel restore; completions
// cannot resurrect a removed account or overwrite an edited credential.
internal class Servers(private val prefs: SharedPreferences, private val publish: () -> Unit) {
    private val pool = Executors.newFixedThreadPool(6)
    private val book = Library.read(prefs.getString("library", null), prefs.getString("origin", "").orEmpty(),
        prefs.getString("login", null), prefs.getBoolean("guest", false), prefs.getString("last", "").orEmpty())
    val accounts: List<Account> get() = book.accounts
    val preferred get() = book.find(book.preferred) ?: accounts.firstOrNull()
    var restoring = accounts.isNotEmpty()
    private var nextToken = 0
    private var closed = false
    val hint get() = prefs.getString("origin", "").orEmpty()

    fun channels() = book.channels()
    fun find(origin: String) = book.find(origin)
    fun close() { closed = true; pool.shutdownNow() }

    @android.annotation.SuppressLint("ApplySharedPref") // Confirm login changes and sign-out on disk.
    private fun save(sync: Boolean = false): Boolean {
        val editor = prefs.edit().putString("library", book.encode())
            .remove("login").remove("guest").remove("last")
        return if (sync) editor.commit() else { editor.apply(); true }
    }

    fun restore() {
        if (accounts.isNotEmpty()) save()
        accounts.forEach { refresh(it) }
    }

    fun remember(account: Account, id: String) {
        account.last = id
        if (!account.guest && account.login == null) return
        book.preferred = account.origin
        save()
    }

    fun remove(account: Account): Boolean {
        restoring = false
        book.remove(account)
        account.endpoint = null
        prefs.edit().putString("origin", account.origin).apply()
        val ok = save(true)
        publish()
        return ok
    }

    fun connect(connection: Connection): Boolean {
        restoring = false
        val origin = connection.endpoint.origin
        val old = find(origin)
        val account = Account(origin, connection.saved, connection.endpoint.guest)
        if (old == null) book.accounts.add(account) else book.accounts[book.accounts.indexOf(old)] = account
        install(account, connection)
        val ok = save(true)
        publish()
        return ok
    }

    private fun install(account: Account, connection: Connection) {
        val current = account.endpoint
        val endpoint = connection.endpoint
        if (current == null || !current.authorization.contentEquals(endpoint.authorization)) {
            account.token = ++nextToken
            account.endpoint = endpoint
        }
        account.stations = connection.stations
        account.optional = connection.optional
        account.error = ""
    }

    fun refresh(account: Account) {
        if (account.loading || closed || account !in accounts) return
        account.loading = true
        val session = account.endpoint
        val login = account.login
        val last = account.last
        pool.execute {
            // A temporary sign-in has no ciphertext and is valid only in this process.
            val next = if (session != null && !session.guest && login == null) Connection(session, null)
                else Connection(Endpoint(account.origin), login)
            val result = next.discover(last)
            main.post {
                if (closed || account !in accounts) return@post
                account.loading = false
                if (result == 0) install(account, next) else {
                    account.error = when (result) {
                        1, 2 -> "Sign in required"
                        3 -> "No BRP stations"
                        else -> "Unavailable"
                    }
                    if (result != 4) {
                        account.stations = emptyList()
                        account.endpoint = null
                    } else if (!account.streaming) account.endpoint = null
                }
                publish()
            }
        }
    }
}
