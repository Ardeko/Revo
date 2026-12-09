# Ardio Eclipse görsel varlıkları

| Dosya | Ölçü (piksel) | Boyut (bayt) | Kullanım notu |
| --- | ---: | ---: | --- |
| [logo-mark.png](logo-mark.png) | 1024 × 1024 | 260741 | Gümüş tutulma yayı ve yükselen ses dalgasından oluşan marka işareti. Şeffaf zemini sayesinde koyu başlıklarda tek başına kullanılabilir. |
| [aurora-layer.webp](aurora-layer.webp) | 2400 × 1350 | 1104302 | Mor, mavi ve camgöbeği ışık bantları kenarlarda tam siyaha söner. Yatay kaydırma için siyah zemin üzerinde `background-repeat: repeat-x` kullanın. Yavaş dönüşte katmanı görünür alandan büyük tutun. |
| [corona-hero.webp](corona-hero.webp) | 2400 × 1350 | 73670 | Ana karşılama alanında tutulmayı merkezde tutun. Metni ince koronanın dışındaki koyu yan alanlardan birine yerleştirin. |
| [grain-tile.png](grain-tile.png) | 512 × 512 | 33431 | İnce, açık gri film dokusunu doğal ölçüsünde `background-repeat: repeat` ile iki eksende döşeyin. Taneciklerin opaklığı alfa kanalında yaklaşık %6 ile sınırlıdır. |
| [orb-glow.png](orb-glow.png) | 1024 × 1024 | 1222569 | Gümüş-mor parıltıyı konuşan katılımcının halkasının arkasına ortalayın. Şeffaf kenarları sayesinde ışık koyu yüzeye yumuşakça karışır. |
| [og-base.png](og-base.png) | 1200 × 630 | 357574 | Sosyal medya paylaşım kartında logo ve metni soldaki koyu alana yerleştirin. Sağdaki tutulmayı ve altındaki aurora bandını görünür bırakın. |
| [starfield.webp](starfield.webp) | 2400 × 1350 | 731172 | Seyrek yıldızlı uzay dokusunu arayüzün en alt katmanında iki eksende döşemek için `background-repeat: repeat` kullanın. |
| [empty-orbit.png](empty-orbit.png) | 800 × 800 | 129744 | Katılımcı bekleme ekranında koyu yüzeye ortalayın. Şeffaf zemindeki gümüş yörüngeler ve ışık noktaları bekleyen katılımcıları simgeler. |

## Katmanlı gezegen (oda ekranı)

Python/NumPy ile prosedürel üretildi (Codex kullanım sınırı nedeniyle); geometri CSS'teki oranlara göre ayarlıdır. Gökyüzü olarak `starfield.webp` kullanılır.

| Dosya | Ölçü (piksel) | Kullanım notu |
| --- | ---: | --- |
| [planet/body.webp](planet/body.webp) | 1600 × 1600 | Şeffaf, tuvalin %92'sini dolduran karanlık küre; sağ üstte gümüş hilal kenar ışığı. Sabit durur, ışık yönü değişmez. |
| [planet/ring.webp](planet/ring.webp) | 1536 × 1536 | Şeffaf, tepeden görülmüş halka (iç yarıçap %26, dış %49). CSS `rotateX(75deg)` ile yatırılır ve 360 sn'de bir tur döner; arka yarı gezegenin arkasında, ön yarı önündedir. |
| [planet/aura.webp](planet/aura.webp) | 1600 × 1600 | Şeffaf hale; iç yarıçap %29 boş, ışık yönünde daha parlak. 11 sn'lik döngüyle yavaşça yayılıp toplanır. |

