# Ar-Ge Numune Depo

GitHub Pages üzerinde çalışan, ortak veriyi Firebase Realtime Database'de
saklayan esnek liste ve stok takip uygulamasıdır.

## Erişim düzeni

- Uygulama açılırken kullanıcıdan hesap veya parola istemez. Bütün normal
  oturumlar Firebase Authentication'daki tek ortak standart hesaba bağlanır.
- Günlük işlemlerde hareket kaydına yazılacak ad, tarayıcıda yerel olarak tutulur.
- Liste, kart ve sütun düzenleme gibi yönetici işlemlerinde yönetici parolası
  istenir.
- Doğru parola girildiğinde yönetici modu 15 dakika açık kalır. Her yönetici
  işlemi süreyi yeniden başlatır.
- Yönetici modu kapatıldığında uygulama tekrar ortak standart hesaba döner.
- Yönetici parolası kaynak kodunda veya Realtime Database'de tutulmaz; Firebase
  Authentication hesabı tarafından doğrulanır.

Ortak standart hesabın e-posta/parolası, yönetici e-posta adresi ve süre
`assets/js/firebase-config.js` içindeki `DepoAccessConfig` nesnesinden
değiştirilebilir. Standart hesabın bilgileri istemci kodunda göründüğü için bu
hesaba kesinlikle yönetici yetkisi verilmemelidir. Yönetici parolası bu dosyaya
yazılmaz.

## Firebase kurulumu

Firebase Console > Authentication > Sign-in method bölümünde yalnız
`Email/Password` sağlayıcısının açık olması yeterlidir. Uygulama standart hesabı
ilk bağlantıda otomatik oluşturur; daha sonraki bütün tarayıcılar aynı hesabı
kullanır. Anonymous sağlayıcısı kapatılabilir.

`DepoAccessConfig.administratorEmail` ile aynı e-posta adresine sahip tek bir
Firebase Authentication hesabı yönetici hesabıdır. Realtime Database Rules
bölümüne `firebase-database-rules.json` içeriği uygulanmalıdır.

## Excel dışa aktarma

- `Dosya > Excel (.xlsx) dışa aktar` aktif listenin görünen sütunlarını gerçek
  Excel çalışma kitabı olarak indirir.
- Tüm satırlar veya checkbox ile işaretlenmiş satırlar aktarılabilir.
- CSV aktarımı daha basit sistemlerle uyumluluk için ayrıca korunur.

## PDF form şablonları

- Yönetici `Düzen > PDF şablonları` bölümünden aktif listeye bir PDF formu
  yükleyebilir.
- PDF üzerine sürüklenebilir ve boyutlandırılabilir metin ve onay kutusu alanları eklenir. Her
  alan bir liste sütununa, sabit metne, bugünün tarihine veya kullanıcı adına
  bağlanabilir.
- Onay kutusu, bağlı sütun `true`/`1`/`Evet` ise veya yazılan değerle eşleşirse
  işaretlenir. Boşsa yalnız kutu basılır; elle doldurulabilir.
- Yazı tipi, punto, kalınlık, renk, yatay/dikey hizalama ve taşma davranışı
  şablonda saklanır.
- PDF çıktısında metin seçilebilir ve aranabilir; Türkçe karakterler için
  Liberation fontları gömülür. Onay kutuları vektör olarak çizilir.
- PDF dışa aktarırken önce üretilen dosya sayfa sayfa önizlenir. `PDF İndir`
  düğmesi aynı dosyayı indirir; `Geri dön` indirme yapmadan seçim ekranına döner.
- Aynı sayfada birden fazla form varsa her alanın `Kayıt sırası` değerini
  belirtin (örneğin üst form 1, alt form 2). Aynı numaralı alanlar aynı satırdan
  beslenir. Satırlar checkbox işaretleme sırasıyla yerleşir; kalan boş kayıt
  alanları basılmaz. Kapasite aşılınca şablonun tüm sayfaları tekrarlanır.
- PDF editörü %30–500 yakınlaştırmayı, kaydırıcı ve Ctrl + fare tekerleği ile
  destekler. Alanlar küçük form hücrelerine kadar daraltılabilir.
- Ctrl+tıklama veya boş alandan dikdörtgen çizerek birden fazla alanı seçin.
  Ctrl+C/Ctrl+V ile grubu çoğaltın, birlikte sürükleyin ve Kayıt sırası
  değerini seçili alanlara topluca uygulayın. Ctrl+A sayfadaki alanları seçer.
- Normal kullanıcı `Dosya > PDF şablonundan çıktı al` ile checkbox kullanarak
  seçtiği satırları tek bir doldurulmuş PDF dosyasına aktarabilir. Checkbox
  seçimi yoksa tıklanmış olan tek satır kullanılır.
- PDF şablonları ve alan yerleşimleri Firebase'de ortak tutulur. Realtime
  Database yazma sınırını aşmamak için bir şablon dosyası en fazla 4 MB olabilir.
- Bu özellik mevcut Excel dışa aktarmadan bağımsızdır; Excel çıktısının çalışma
  biçimini değiştirmez.

## Esnek listeler

- Her liste kendi sütun düzenini taşır; bir listedeki değişiklik diğer listeleri
  etkilemez.
- Yönetici `Düzen > Tanımlamalar` bölümünden sütun ekleyebilir, yeniden
  adlandırabilir veya silebilir.
- Sütun tipi metin, uzun metin, sayı, tarih, checkbox ya da combobox olabilir.
- Combobox seçenekleri aynı ekranda tanımlanır. Kategori ve kılıf da normal
  combobox sütunlarıdır; ayrı katalog tutulmaz.
- Sütun şeması, kayıtlar ve hareket geçmişi Firebase'de ortaktır.

## Sütunlu arama

- Normal metin bütün sütunlarda aranır: `PTC`.
- `//` önceki değeri belirtilen sütunla sınırlar: `PTC//Malzeme Adı`.
- `;;` birden fazla koşulu ayırır:
  `PTC//Malzeme Adı ;; YENİ3//Kutu`.
- Tırnak içindeki `//` ve `;;` işaretleri normal arama metnidir.
- Kullanıcı `//` yazdığında yalnız aktif listenin güncel sütunları önerilir;
  gizlenmiş fakat silinmemiş sütunlar da aranabilir.

## Güvenlik sınırı

Bu sürüm yedi kişilik şirket içi kullanım için sade tutulmuştur. Yönetici kapısı
normal kullanıcıların arayüzden tanım ve kart değiştirmesini engeller. Mevcut
Firebase veri yapısında listeler dizi halinde saklandığı için teknik bilgisi olan
bir kişi doğrudan Firebase API çağrısıyla arayüz kapısını aşabilir. Tam sunucu
taraflı yetkilendirme gerekirse verinin kayıt bazında ayrılması veya PHP/Cloud
Function gibi bir API katmanı eklenmesi gerekir.

Kurallardaki `users`, `userDirectory` ve `rolesByUid` yazma yasakları yalnız eski
sürümlerin bıraktığı alanların tekrar değiştirilmesini önler; uygulama bu alanları
okumaz veya üyelik amacıyla kullanmaz.

## Veri kaynağı

GitHub Pages yalnız uygulama dosyalarını yayınlar. Canlı listeler, stok miktarları
ve hareket geçmişi Firebase Realtime Database içinde tutulur; depoda ayrıca stok
JSON'u veya başlangıç verisi bulundurulmaz. JSON dışa aktarma yalnız kullanıcı
tarafından alınan yedek içindir.

## GitHub Pages güncellemesi

1. `index.html`, `firebase-store-v4.js`, `firebase-database-rules.json` ve
   `assets` klasörünü GitHub deposundaki aynı yolların üzerine yükleyin.
2. Değişiklikleri `main` dalına kaydedin.
3. Firebase kurallarını güncel dosyayla eşitleyin.
4. GitHub Pages yayımlandıktan sonra uygulama sayfasını bir kez zorla yenileyin.

## Yerel çalışma

Klasörde bir HTTP sunucusu başlatın. Uygulama doğrudan `file://` adresinden
açılmamalıdır.
