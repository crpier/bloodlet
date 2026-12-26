package org.bloodlet.radio

import org.json.JSONArray
import org.json.JSONObject

internal data class Station(val id: String, val name: String)

// Only sealed records and guest markers persist. No session headers, directory
// metadata or server-supplied URLs belong in preferences.
internal class Account(val origin: String, var login: String?, var guest: Boolean) {
    var last = ""
    var endpoint: Endpoint? = null
    var stations = emptyList<Station>()
    var token = 0
    var optional = false
    var streaming = false
    var loading = false
    var error = ""
    val status get() = when {
        loading -> "Connecting…"
        error.isNotEmpty() -> error
        endpoint == null -> "Sign in required"
        stations.size == 1 -> "Connected · 1 station"
        else -> "Connected · ${stations.size} stations"
    }
}

internal class Channel(val account: Account, val station: Station, val label: String) {
    val endpoint = account.endpoint
    val token = account.token
    fun row() = JSONObject().put("owner", token).put("id", station.id).put("name", label)
        .put("available", endpoint != null)
}

internal class Library {
    val accounts = mutableListOf<Account>()
    var preferred = ""
    fun find(origin: String) = accounts.find { it.origin == origin }
    fun remove(account: Account) {
        accounts.remove(account)
        if (preferred == account.origin) preferred = ""
    }

    fun channels(): List<Channel> {
        val names = accounts.flatMap { it.stations }.groupingBy { it.name }.eachCount()
        return accounts.flatMap { server -> server.stations.map {
            val label = if (names[it.name] == 1) it.name else "${it.name} · ${server.origin.substringAfter("://")}"
            Channel(server, it, label)
        } }
    }

    fun encode(): String {
        val rows = JSONArray()
        for (a in accounts) {
            if (!a.guest && a.login == null) continue
            rows.put(JSONObject().put("origin", a.origin).put("login", a.login)
                .put("guest", a.guest).put("last", a.last))
        }
        return JSONObject().put("servers", rows).put("preferred", preferred).toString()
    }

    companion object {
        fun read(data: String?, origin: String, login: String?, guest: Boolean, last: String): Library {
            val result = Library()
            if (data == null) {
                if (origin.isNotEmpty() && (login != null || guest)) {
                    result.accounts.add(Account(origin, login, guest).also { it.last = last })
                    result.preferred = origin
                }
                return result
            }
            val root = JSONObject(data)
            val rows = root.getJSONArray("servers")
            repeat(rows.length()) { i ->
                val item = rows.getJSONObject(i)
                val address = item.getString("origin")
                val sealed = if (item.has("login")) item.getString("login") else null
                result.accounts.add(Account(address, sealed, item.getBoolean("guest")).also { it.last = item.getString("last") })
            }
            result.preferred = root.optString("preferred")
            return result
        }
    }
}
