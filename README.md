# Ardio

ASP.NET Core 10 + SignalR + WebRTC ile Türkçe sesli ve yazılı sohbet. Windows masaüstü istemcisi Photino/WebView2 kullanır. Ses ve görüntü WebRTC üzerinden katılımcılar arasında iletilir; SignalR oda ve bağlantı sinyalleşmesini yönetir.

## Yerel çalıştırma

.NET 10 SDK gereklidir. Proje dizininde:

```powershell
dotnet run --no-launch-profile -- --web --urls http://127.0.0.1:5187
```

Tarayıcıda `http://127.0.0.1:5187` adresini açın. Mikrofon ve AudioWorklet için localhost veya HTTPS gerekir.

Masaüstü penceresini yerel sunucuya bağlamak için ikinci terminalde:

```powershell
dotnet run --no-launch-profile -- --server=http://127.0.0.1:5187
```

Parametresiz Windows uygulaması `Program.cs` içindeki uzak sunucuya bağlanır. Kaynak kodda yapılan değişiklikler kurulu uygulamanın bağlandığı uzak sunucuya otomatik yüklenmez. Masaüstü istemcilerine yeni arayüz ve ses motorunun ulaşması için web sunucusunun yeni sürümle yayımlanması gerekir.

## Arayüz

Eclipse arayüzü mevcut koyu uzay temasını siyah–gümüş yüzeyler, uygulama için üretilen bir arka plan, konuşma durumunu gösteren katılımcı kartları, davet kartı ve sabit ses kontrolleriyle yeniler. Kamera ve ekran paylaşımı açıldığında oda otomatik olarak medya düzenine geçer. Giriş, oda listesi, mobil ekranlar ve dört sekmeli ayarlar aynı görsel dili kullanır. Görünüm tercihleri cihazda saklanır; klavye ile sekmeler, katılımcı ses ayarları ve pencereler yönetilebilir.

Giriş, eski sürümdeki tam ekran hareketli duvar kâğıdı ve sağdaki sade form düzenini korur. Görünüm ayarlarında Eclipse, soyut İpek ve Sade arka planları seçilebilir. Hareketli katman yerel Canvas ile çizilir; en fazla 30 kare/saniye, sınırlı çizim çözünürlüğü, görünmeyen sekmede/ekran dışında duraklama ve azaltılmış hareket desteği vardır. Ayrı duvar kâğıdı hareketi anahtarı da bulunur. Mobil Ses alanı / Sohbet geçişi gelen gerçek mesajların okunmamış sayısını gösterir. Ayar başlığı ve kapatma düğmesi içerik kayarken sabit kalır.

Katılımcı kartları bağlantı başına korunur ve yerinde güncellenir: katılan kart yaylanarak gelir, ayrılan kart solar, diğerleri yeni yerlerine kayar. Izgara boş alanı ölçüp kart boyutunu kişi sayısına göre seçer. Konuşan kişinin halkası ve beş çubuklu göstergesi ses seviyesini izler; aynı seviye kamera karesini ve odada konuşuldukça duvar kâğıdının parıltısını da etkiler. Her kişinin avatar rengi adından türetilir, ızgarada ve sohbette aynı kalır. Hareketi azalt seçeneği ve sistem tercihi bu hareketlerin tamamını durdurur, durum renkleri görünür kalır.

Aurora katmanı (`ardio-fx.css`, `ardio-fx.js`) giriş ve oda listesine tutulma, hareketli aurora, yıldız parallaksı, border beam, spotlight kartlar, shimmer başlık, sayı yuvarlama ve canlı equalizer ekler. Oda listesindeki "Frekansını bul." başlığı `fluid-type.js` ile çizilir: imleç geçtikçe sıvı cam harflerin içini aydınlatır (21st.dev FluidType bileşeninin bağımlılıksız WebGL2 portu). Oda ekranındaki halkalı gezegen ayrı katmanlardan oluşur: halka 3B olarak yatırılıp altı dakikada bir tur döner, hale yavaşça yayılıp toplanır, yıldızlar hafifçe kayar; girişteki korona da yedi dakikada bir tur döner. Davet bağlantısı kopyalanınca kod rozetinde kısa bir sonar sahnesi oynar. Tüm hareketler "Hareketi azalt", sistem tercihi ve duvar kâğıdı hareketi ayarına uyar. Paylaşım önizlemesi `wwwroot/img/ardio/og-image.jpg`; görsel varlıkların listesi [MANIFEST](wwwroot/img/ardio/MANIFEST.md).

Görselin dosyası ve üretim istemi: [Eclipse asset notları](wwwroot/img/atmosphere/ASSET-NOTES.md).

## Ses davranışı

- RNNoise 0.2 (2024 modeli), 48 kHz AudioWorklet hattında çalışır. Kullanılabilir değilse tarayıcının gürültü engellemesine geri dönülür; aktif işlem durumu ayarlarda gösterilir. Edge'de ölçülen: sabit gürültüyü ~70 dB bastırır (önceki 2018 modeli 9–17 dB), konuşma seviyesini aynı korur; ses iş parçacığında 10 ms'lik çerçeve başına ~0,55 ms (gerçek zamanın ~%5,5'i) harcar. İşlemci, yükünü her 2 saniyede ölçüp `denoiserLoad` ile bildirir.
- Ayarlardaki "Gürültü engelleme modeli" ile "Yüksek · DeepFilterNet3" seçilebilir. Model sunucunun kendisinden (`wwwroot/js/noise-suppressor/deepfilter/df3.wasm.gz`, 12 MB) ilk seçimde bir kez indirilir; bu sırada RNNoise 0.2 çalışmaya devam eder, indirme bitince mikrofon kendiliğinden DeepFilterNet3'e geçer. Model ses iş parçacığında değil ayrı bir Web Worker'da çalışır; AudioWorklet köprüsü çerçeveleri sıfır kopyayla aktarır ve iki çerçevelik (20 ms) tampon tutar. RNNoise bu modda yalnızca konuşma algılar. Edge'de ölçülen: sabit gürültüyü 40 dB sınırına kadar bastırır, konuşma seviyesini korur (çıkış/giriş 1,01; RNNoise 0.2'de 0,50), 10 ms'lik çerçeve başına ~1,4 ms işçi süresi harcar ve RNNoise'a göre ~26 ms ek gecikme getirir. Model inemezse, işçi gerçek zamandan yavaş kalıp kuyruğu 150 ms'yi aşarsa ya da sık sık gecikirse (her kesintide tampon 60 ms'ye kadar büyür; 30 saniye içinde 8 kesinti olursa) hat sesi kesmeden RNNoise 0.2'ye döner ve ayarlarda bildirilir. Seçim tarayıcıda saklanır.
- RNNoise her 10 ms için bir konuşma olasılığı üretir; ses kapısı bunu enerji eşiğiyle birlikte kullanır. Gürültü engelleme açıkken eşiği geçen ama konuşma sayılmayan sesler iletilmez. RNNoise çalışmıyorsa kapı yalnızca eşiğe bakar; eşik 0 filtreyi kapatır. Ayarlardaki seviye göstergesi eşik çizgisini ve sesin iletilip iletilmediğini gösterir.
- İletim kalitesi Standart 48, Yüksek 64 (varsayılan) veya Stüdyo 128 kbps Opus olabilir; değişiklik bağlantı yenilenmeden uygulanır. Her istemci 128 kbps'ye kadar alabildiğini bildirir, gönderilen kaliteyi gönderen seçer.
- Destekleyen tarayıcılarda Opus RED (RFC 2198) otomatik seçilir: her paket bir önceki çerçevenin yedeğini taşır, tek paket kayıpları duyulmadan kurtarılır. Ses bant genişliği yaklaşık iki katına çıkar (Edge'de ölçülen: varsayılan 64 kbps'de katılımcı başına ~128 kbps ses yükü + ~11 kbps paket başlığı yukarı yön; mesh yapıda katılımcı sayısıyla çarpılır). Opus, seçilen bit hızını yedekten bağımsız olarak tam kullanır.
- "Otomatik ses dengesi" açıkken tarayıcının kazanç kontrolüne ek olarak RNNoise'dan sonra konuşmaya duyarlı bir seviye dengeleyici çalışır. Yalnızca RNNoise'un konuşma saydığı anlardan öğrenir; sessizlik ve oda gürültüsü kazancı yükseltmez. Konuşmayı yaklaşık -20 dBFS'ye getirir (en fazla ±10 dB; saniyede 3 dB yükselir, 8 dB düşer), mikrofon kazancı bunun üzerine eklenir. RNNoise çalışmıyorsa dengeleyici devre dışı kalır. İleriye bakan tepe sınırlayıcı çıkışı -1 dBFS altında tutar.
- Katılma, ayrılma, mikrofon ve kulaklık değişiklikleri kısa bildirim sesleriyle onaylanır; ayarlardaki "Arayüz sesleri" ile kapatılabilir.
- Yankı iptali, otomatik kazanç, mikrofon kazancı, giriş hassasiyeti, bas-konuş, giriş/çıkış aygıtı ve dinleme seviyesi ayrı ayarlardır.
- Mikrofon testi kulaklıkla kullanılmalıdır. Seçilen çıkış aygıtını değiştirmek tarayıcının `setSinkId` desteğine bağlıdır.
- Bas-konuş ve klavye kısayolları uygulama odaktayken çalışır; sistem genelinde kısayol değildir.
- Tarayıcı testleri sanal mikrofon/kamera kullanır. Fiziksel mikrofon, klavye/fan gürültüsü, Bluetooth aygıtı ve farklı ağlar gerçek donanımda ayrıca denenmelidir.

## TURN ve dağıtım

Kısıtlı ağlar veya bazı mobil bağlantılar için TURN gerekir. Cloudflare TURN kimlik bilgilerini yalnızca sunucu ortamında tanımlayın:

```text
Turn__KeyId=<TURN key id>
Turn__ApiToken=<API token>
```

`/ice/servers` kısa ömürlü ICE yapılandırmasını döndürür. Ana API tokenı istemciye gönderilmez. TURN yapılandırılmadığında STUN kullanılır; bu durumda tüm ağlarda bağlantı garantisi yoktur.

```powershell
dotnet publish -c Release -o artifacts/publish
```

Dockerfile sunucu modunda çalışır. Odalar bellekte tutulur; sunucu yeniden başlatıldığında geçici odalar kaybolur. Mevcut medya yapısı mesh'tir: çok büyük odalar için SFU, kalıcı hesaplar ve çok sunuculu oda durumu ayrı mimari çalışması gerektirir.

## Doğrulama

Node.js 20+ yalnızca geliştirme araçları için gereklidir. SignalR tarayıcı paketi yerelde sürümlenmiştir; uygulama açılışında CDN indirmesi gerekmez.

```powershell
npm.cmd ci
npm.cmd run vendor
npx.cmd playwright install chromium
dotnet build
npm.cmd test
npm.cmd run test:backend
npm.cmd run test:e2e
```

Playwright testleri sunucuyu otomatik başlatır; iki ayrı tarayıcı oturumuyla WebRTC paket iletimi, mesajlaşma, sessize alma, kamera, ses ayarı kalıcılığı, mikrofon izni reddi ve mobil yerleşimi doğrular. Rapor `playwright-report/index.html`, ekran görüntüleri `test-results/` altında oluşur.

Gerçek WASM ses testleri, sabit gürültünün en az 40 dB azaldığını, DeepFilterNet3'ün işçide gürültüyü 26 dB'den fazla bastırıp konuşmayı koruduğunu ve ek gecikmesinin sınırlı kaldığını, model inmediğinde ya da işçi takıldığında veya gerçek zamandan yavaş kaldığında konuşmanın RNNoise 0.2 ile kesintisiz sürdüğünü, ayarlardaki model seçiminin canlı mikrofona uygulanıp hatırlandığını, ses iş parçacığı yükünün %15'in altında kaldığını, sentetik konuşmanın işlenmiş çıkıştan duyulabilir seviyede geçtiğini ve seviye dengeleyicinin kısık konuşmayı kırpmadan yükselttiğini ayrı ayrı ölçer. Playwright'ın kendi Chromium sürümü kurulu değilse testler `use.channel: 'msedge'` ile kurulu Edge'de (WebView2'nin motoru) da çalışır. Birim testleri ses kapısının davranışını ve hata durumlarını; backend kontrolleri oda üyeliğini, eşzamanlı katılımı, moderatör devrini, şifreleri ve TURN yanıtlarını kapsar.

SignalR varlıklarını güncellerken `package.json` sürümünü ve lockfile'ı birlikte güncelleyin, ardından `npm.cmd run vendor` çalıştırın. Aynı komut RNNoise 0.2 modülünü `@jitsi/rnnoise-wasm` paketinden (Apache-2.0; RNNoise BSD-3-Clause) `wwwroot/js/noise-suppressor/rnnoise-0.2.wasm` olarak çıkarır ve dışa aktarım adlarını denetler; paket güncellenip adlar değişirse komut hata verir. DeepFilterNet3 modülü de `@lofcz/deepfilternet-web` paketinden (libDF, MIT/Apache-2.0; model gömülü) hata ayıklama adları atılıp gzip ile sıkıştırılarak `deepfilter/df3.wasm.gz` olarak çıkarılır; beklenen dışa ve içe aktarımlar denetlenir. Tarayıcı dosyayı `DecompressionStream` ile açar, bu yüzden sunucuda ek sıkıştırma ayarı gerekmez. Microsoft istemcisinin dağıtım yöntemi: [SignalR JavaScript client](https://learn.microsoft.com/aspnet/core/signalr/javascript-client?view=aspnetcore-10.0).
