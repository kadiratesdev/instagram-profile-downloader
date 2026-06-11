# Instagram Profile Downloader

Chrome icin unpacked eklenti. Instagram'da tarayicida zaten gorulebilen profil, story ve highlight medyalarini toplu yakalayip tek ZIP dosyasi olarak indirmeye yardimci olur.

Eklenti gizli, suresi dolmus veya hesabinin erisemedigi icerikleri acmaya calismaz. Yalnizca mevcut oturumun Instagram web arayuzunde erisebildigi medya URL'leri kullanilir.

## Ozellikler

- Profil sayfasindan gonderi, aktif story ve sabit story toplama
- Story/highlight ekranindan anlik medya tarama
- Story ekraninda otomatik ilerleyerek medya toplama
- Gorsel/video filtreleme ve secimli indirme
- Tum medyalari tek ZIP dosyasina yazma
- ZIP icinde duz dizin veya `profil/tarih/dosya` klasor yapisi secimi
- Chrome extension popup arayuzu ve profil sayfasi icinde hizli indirme modali

## Kurulum

1. Bu repoyu indir veya klonla.

   ```powershell
   git clone https://github.com/kadiratesdev/instagram-profile-downloader.git
   ```

2. Chrome'da `chrome://extensions` sayfasini ac.
3. Sag ustten `Developer mode` / `Gelistirici modu` secenegini ac.
4. `Load unpacked` / `Paketlenmemis oge yukle` ile repo klasorunu sec.
5. Instagram'da bir profil, story veya highlight sayfasi ac.
6. Eklenti ikonuna tikla.

## Kullanim

### Profil Sayfasindan Indirme

Instagram profil sayfasina girince profil bolgesinde `Icerikleri Indir` dugmesi gorunur. Dugme, indirme seceneklerini iceren bir modal acar.

Secenekler:

- `Gonderileri indir`
- `Storyleri indir`
- `Sabit storyleri indir`
- `Hepsini sec`
- `Hepsini ayni dizine kaydet`
- `Gonderi limiti`

Baslatildiginda eklenti erisilebilen profil gonderilerini, aktif storyleri ve highlight iceriklerini Instagram web/API yanitlarindan kesfeder. Gecerli medya dosyalari tek ZIP olarak indirilir.

### Story ve Highlight Sayfasindan Toplama

Popup uzerindeki araclar:

- `Tara`: O anda ekranda gorunen story medyasini ve video kaynaklarini toplar.
- `Otomatik topla`: Story ekraninda ileri tusunu bulmaya calisir ve her adimda medyayi yakalar.
- `Listeyi yenile`: O sekme icin yakalanan medyalari yeniden listeler.
- `Tumunu ZIP indir`: Filtrede gorunen tum medyalari indirir.
- `Secilileri indir`: Sadece isaretlenen medyalari indirir.
- `Temizle`: O sekme icin yakalanan listeyi sifirlar.

Ornek story adresleri:

```text
https://www.instagram.com/stories/kullaniciadi/
https://www.instagram.com/stories/highlights/18121025863639779/
```

## Cikti

ZIP dosyasi varsayilan Chrome indirme klasorune kaydedilir.

```text
Downloads/InstagramBulkStories_<profil-veya-highlight>_<tarih>.zip
```

`Hepsini ayni dizine kaydet` acikken ZIP icindeki dosyalar tek dizinde durur. Kapaliyken dosyalar `profil/tarih/dosya` yapisinda klasorlenir.

## Gelistirme

Bu proje ek build adimi gerektirmez. Dosyalar dogrudan Chrome tarafindan unpacked extension olarak yuklenir.

Temel dosyalar:

- `manifest.json`: Chrome extension tanimi
- `popup.html`: Popup arayuzu
- `popup.js`: Popup davranislari, ZIP olusturma ve indirme akisi
- `content.js`: Instagram sayfasindan medya kesfi ve profil sayfasi modali
- `background.js`: Sekme bazli medya kaydi ve request yardimcilari
- `zip-worker.html`, `zip-worker.js`: Sayfa icinden ZIP indirme yardimcisi
- `icons/`: Eklenti ikonlari ve kaynak logo

Soyle hizli syntax kontrolu yapilabilir:

```powershell
node --check popup.js
node --check content.js
node --check background.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest ok')"
```

## Notlar

- Instagram arayuzu sik degisebilir. Otomatik ilerletme her ekranda kusursuz calismayabilir.
- Video indirirken eklenti tam medya dosyalarini kullanmaya calisir. Parcalanmis MP4 segmentleri tek basina oynatilabilir video olmadigi icin ZIP'e alinmaz.
- Chrome'da "Her dosyayi kaydetmeden once nereye kaydedilecegini sor" acik olsa bile tek ZIP yaklasimi dosya basina pencere acilmasini azaltir.
- Indirdigin icerikleri kullanmadan once ilgili kisilerin haklarina, gizliligine ve Instagram kullanim kosullarina dikkat et.

## Baglantilar

- Website: [kadirates.dev](https://kadirates.dev/)
- GitHub: [kadiratesdev](https://github.com/kadiratesdev/)
