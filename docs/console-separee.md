# Console Headscale séparée sur Cloudron

Cette configuration optionnelle donne une adresse distincte à la console d’administration. Utilisez vos propres adresses à la place de `https://coord.example.test` et de `https://console.example.test`.

La console est une **seconde app Cloudron**, sur le même serveur. Cloudron authentifie tous ses accès. **Require VPN** se règle sur cette app uniquement. Les appareils et les pages d’enrôlement utilisent l’adresse de coordination sans VPN Cloudron. Les deux apps doivent tourner simultanément.

## Préparer les deux apps

1. Sauvegardez l’app Headscale. Mettez-la à jour avec une image construite depuis la racine de ce dépôt. La séparation s’active à l’étape **Relier et activer**.
2. Depuis le répertoire `admin`, lancez `cloudron install` et choisissez l’adresse HTTPS de la console. L’app répond au contrôle de santé dès l’installation. La console devient utilisable après sa liaison à l’app de coordination. [Tutoriel Cloudron sur l’installation depuis les sources](https://docs.cloudron.io/packaging/tutorial/)
3. Dans les contrôles d’accès de **Headscale Console**, autorisez uniquement les comptes ou groupes d’administration. Cloudron exige une connexion quelle que soit la position de **Require VPN**. Laissez cette case décochée sur l’app de coordination pour que les appareils puissent se connecter et s’enrôler. Si nécessaire, configurez le VPN ou les adresses autorisées sous **Network**. [Documentation Cloudron](https://docs.cloudron.io/network/#vpn-protection)
4. Relevez l’UUID d’instance de l’app de coordination dans la sortie de `cloudron list`. Générez un secret partagé aléatoire sur un poste sûr.

   ```sh
   python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
   ```

   Conservez-le dans un gestionnaire de secrets. Les deux sauvegardes Cloudron contiendront également ce secret.

Sur un pilote installé depuis une image locale, suspendez les mises à jour automatiques de ce pilote si son catalogue peut réinstaller une image qui ignore `admin-split.json`. En production, activez la séparation après avoir publié une version du catalogue qui prend en charge ce fichier.

## Relier et activer

Dans le terminal de **chacune des deux apps**, exécutez cette commande et collez le même secret à l’invite masquée.

```sh
python3 -c 'import getpass,os; s=getpass.getpass("Secret du relais : "); fd=os.open("/app/data/admin-relay-secret",os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600); os.fchmod(fd,0o600); f=os.fdopen(fd,"w"); f.write(s+"\n"); f.close()'
```

Le secret doit contenir 43 à 128 caractères URL-safe (`A-Z`, `a-z`, chiffres, `_`, `-`). Dans le terminal de **Headscale Console**, créez `/app/data/admin-console.json` avec l’UUID relevé.

```sh
cat > /app/data/admin-console.json <<'EOF'
{"coordinationAppId":"00000000-0000-4000-8000-000000000001"}
EOF
```

Redémarrez **Headscale Console**, puis vérifiez son accès **avant d’activer la séparation** :

- Depuis un réseau autorisé, vérifiez que le nom de la nouvelle console résout et que le navigateur accepte son certificat HTTPS sans avertissement.
- Ouvrez son adresse dans une fenêtre privée et vérifiez que Cloudron vous demande de vous connecter. À ce stade, le but est de vérifier l’accès à Cloudron, pas encore le fonctionnement complet de la console.
- Si l’un des contrôles échoue, arrêtez-vous ici. Ne créez pas `admin-split.json` : la console actuelle doit rester accessible.

Une fois ces contrôles passés, créez `/app/data/admin-split.json` dans le terminal de **Headscale de coordination**, avec l’adresse principale de la nouvelle console. Au redémarrage de l’app de coordination, `/web/` ne servira plus l’interface sur l’ancienne adresse.

```sh
cat > /app/data/admin-split.json <<'EOF'
{"adminOrigin":"https://console.example.test"}
EOF
```

Redémarrez l’app de coordination pour activer la séparation. Si le fichier est incorrect, l’administration est bloquée et la coordination reste accessible. Corrigez le fichier et redémarrez l’app concernée. Les deux copies du secret doivent correspondre.

## Vérifier et revenir en arrière

- Ouvrez la nouvelle console depuis une adresse autorisée. Connectez-vous à Cloudron puis vérifiez que la console et ses opérations fonctionnent. Testez les deux positions de **Require VPN** depuis un réseau hors VPN et hors adresses autorisées. Cloudron doit bloquer l’accès lorsque la case est cochée et demander une connexion lorsqu’elle est décochée.
- Contrôlez le refus de `/web` et de son API sur l’adresse de coordination, avec et sans session Cloudron. Sans session, Cloudron peut afficher son écran de connexion avant que l’app refuse la route.
- Vérifiez que le guide **Connect a device**, la commande affichée après création d'une clé et **Settings → Server address** indiquent l'adresse de coordination. Vérifiez un enrôlement réel et le maintien de la connexion d'un appareil, sans le VPN Cloudron.
- Le mode séparé ferme également l’API native `/api` sur l’adresse publique. Si une intégration administrative utilise cette API, adaptez-la ou utilisez le terminal de l’app de coordination.
- Pour revenir au mode historique, retirez `/app/data/admin-split.json` de l’app de coordination et redémarrez-la. **La console redevient accessible sur son ancienne adresse** avec l’authentification Cloudron. Les anciennes images ignorent le fichier de séparation.

## Fonctionnement et limites

Cloudron protège toute l'entrée admin avec son addon `proxyAuth`. La console accepte les requêtes uniquement du pair TCP `CLOUDRON_PROXY_IP`, avec l'identité et l'ID d'app fournis par le proxy Cloudron et l'hôte attendu. Les adresses `X-Forwarded-For` et les identités envoyées directement par un autre conteneur ne suffisent pas.

La console rejoint l’app de coordination via son UUID DNS interne Cloudron sur le port `8091`. Le relais exige le secret partagé, limite les chemins à `/web` et applique les contrôles d’écriture du proxy API existant. Le serveur UI écoute sur `127.0.0.1:8092` et la clé API est stockée dans l’app de coordination. Le relais utilise HTTP sur le réseau interne Cloudron. Réservez ce déploiement à un serveur et à un réseau de conteneurs de confiance.

L’UUID sert de nom DNS parce que l’adresse IP interne d’une app peut changer. Le test des deux positions de **Require VPN** et d’un enrôlement réel reste à effectuer sur une installation Cloudron de test. [Réseau interne Cloudron](https://docs.cloudron.io/network/#internal-network) · [Variable `CLOUDRON_PROXY_IP`](https://docs.cloudron.io/packaging/cheat-sheet/#environment-variables) · [DNS par ID d’app](https://forum.cloudron.io/topic/10618/how-to-connect-from-one-app-to-another-via-the-internal-network)
