import java.io.Console;
import java.io.FileInputStream;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.util.Arrays;
import java.util.HexFormat;

class VerifySigningStore {
    public static void main(String[] args) throws Exception {
        Console console = System.console();
        if (console == null || args.length != 3) throw new IllegalArgumentException("Use a private interactive terminal: store alias fingerprint");
        char[] password = console.readPassword("PKCS12 password: ");
        try (var file = new FileInputStream(args[0])) {
            if (password == null || password.length == 0) throw new SecurityException("Password required");
            KeyStore store = KeyStore.getInstance("PKCS12");
            store.load(file, password);
            if (!store.entryInstanceOf(args[1], KeyStore.PrivateKeyEntry.class)) throw new SecurityException("Expected private-key alias");
            var cert = store.getCertificate(args[1]);
            var digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()));
            if (!digest.equalsIgnoreCase(args[2])) throw new SecurityException("Signer mismatch");
            var proof = Signature.getInstance("SHA256withRSA");
            byte[] challenge = new byte[64];
            new SecureRandom().nextBytes(challenge);
            proof.initSign((PrivateKey) store.getKey(args[1], password));
            proof.update(challenge);
            byte[] signature = proof.sign();
            proof.initVerify(cert);
            proof.update(challenge);
            if (!proof.verify(signature)) throw new SecurityException("Private-key verification failed");
            System.out.println("Authenticated PKCS12 and verified fresh signing proof: " + digest);
        } finally {
            if (password != null) Arrays.fill(password, '\0');
        }
    }
}
