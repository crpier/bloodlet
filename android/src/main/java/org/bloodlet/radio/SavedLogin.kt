package org.bloodlet.radio

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Basic authentication needs the original authorization value on every
// request. Only the authenticated ciphertext goes into app preferences.
internal object SavedLogin {
    private const val provider = "AndroidKeyStore"
    private const val alias = "bloodlet.listener.v1"
    private const val algorithm = "AES/GCM/NoPadding"
    private const val ivLength = 12

    private fun key(): SecretKey? = KeyStore.getInstance(provider).run {
        load(null)
        getKey(alias, null) as? SecretKey
    }

    private fun createKey(): SecretKey {
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        val spec = KeyGenParameterSpec.Builder(alias, purposes)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, provider).run {
            init(spec)
            generateKey()
        }
    }

    @Synchronized fun seal(origin: String, authorization: String): String {
        val cipher = Cipher.getInstance(algorithm)
        cipher.init(Cipher.ENCRYPT_MODE, key() ?: createKey())
        cipher.updateAAD(origin.toByteArray())
        check(cipher.iv.size == ivLength)
        val bytes = authorization.toByteArray()
        return try {
            Base64.encodeToString(cipher.iv + cipher.doFinal(bytes), Base64.NO_WRAP)
        } finally { bytes.fill(0) }
    }

    @Synchronized fun open(origin: String, record: String): String {
        val data = Base64.decode(record, Base64.NO_WRAP)
        require(data.size > ivLength + 16)
        val cipher = Cipher.getInstance(algorithm)
        cipher.init(Cipher.DECRYPT_MODE, checkNotNull(key()), GCMParameterSpec(128, data, 0, ivLength))
        cipher.updateAAD(origin.toByteArray())
        val bytes = cipher.doFinal(data, ivLength, data.size - ivLength)
        return try { bytes.toString(Charsets.UTF_8) } finally { bytes.fill(0) }
    }
}
